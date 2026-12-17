import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createDatabase } from '../src/db.js';
import { QueueService, AppError } from '../src/queueService.js';
import { seedIfEmpty } from '../src/seed.js';
import { generateQrMatrix, generateQrSvg } from '../src/qr.js';
import { createApp } from '../src/server.js';

describe('QueueService end-to-end workflow', () => {
  let db;
  let clock;
  let qs;

  beforeEach(() => {
    db = createDatabase(':memory:');
    clock = 1764860000000;
    qs = new QueueService(db, () => {
      clock += 1000;
      return clock;
    });
    seedIfEmpty(db, qs, { withSampleTokens: false });
  });

  afterEach(() => {
    db.close();
  });

  it('issues sequential tokens and maintains exact FIFO order and positions', () => {
    const reg = qs.getOfficeQueueSnapshot('registrar');
    const certSvc = reg.services[0];
    const verSvc = reg.services[1];

    const t1 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id, visitorName: 'Alice' });
    const t2 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id, visitorName: 'Bob' });
    const t3 = qs.issueToken({ officeSlug: 'registrar', serviceId: verSvc.id, visitorName: 'Charlie' });

    assert.equal(t1.token_code, 'C-001');
    assert.equal(t2.token_code, 'C-002');
    assert.equal(t3.token_code, 'V-001');

    assert.equal(t1.position, 1);
    assert.equal(t1.aheadCount, 0);
    assert.equal(t2.position, 2);
    assert.equal(t2.aheadCount, 1);
    assert.equal(t3.position, 3);
    assert.equal(t3.aheadCount, 2);

    // Call first token to Counter 1
    const counter1 = reg.counters[0];
    const callRes = qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    assert.equal(callRes.calledToken.id, t1.id);
    assert.equal(callRes.calledToken.status, 'called');
    assert.equal(callRes.calledToken.counter.id, counter1.id);

    // Remaining waiting tokens shift forward
    const t2After = qs.getTokenStatus(t2.id);
    const t3After = qs.getTokenStatus(t3.id);
    assert.equal(t2After.position, 1);
    assert.equal(t2After.aheadCount, 0);
    assert.equal(t3After.position, 2);
    assert.equal(t3After.aheadCount, 1);
  });

  it('prevents calling next on a busy counter until completed or skipped', () => {
    const reg = qs.getOfficeQueueSnapshot('registrar');
    const certSvc = reg.services[0];
    const counter1 = reg.counters[0];

    const t1 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id });
    qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id });

    qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });

    assert.throws(
      () => qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id }),
      (err) => err instanceof AppError && err.code === 'COUNTER_BUSY' && err.statusCode === 409
    );

    qs.startServingToken(t1.id);
    const done = qs.completeToken(t1.id);
    assert.equal(done.token.status, 'completed');

    // Now Counter 1 can call the next token
    const next = qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    assert.equal(next.calledToken.token_code, 'C-002');
  });

  it('supports skipping absent visitors and recalling them later', () => {
    const reg = qs.getOfficeQueueSnapshot('registrar');
    const certSvc = reg.services[0];
    const counter1 = reg.counters[0];

    const t1 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id });
    const t2 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id });

    qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    const skipped = qs.skipToken(t1.id);
    assert.equal(skipped.token.status, 'skipped');
    assert.equal(skipped.token.counter, null);

    // Counter 1 serves t2 and completes
    qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    qs.completeToken(t2.id);

    // Recall t1 back to Counter 1
    const recalled = qs.recallToken(t1.id, counter1.id);
    assert.equal(recalled.token.status, 'called');
    assert.equal(recalled.token.recall_count, 1);
    assert.equal(recalled.token.counter.id, counter1.id);
  });

  it('handles pausing an office and visitor cancellation', () => {
    const reg = qs.getOfficeQueueSnapshot('registrar');
    const t1 = qs.issueToken({ officeSlug: 'registrar', serviceId: reg.services[0].id });
    const cancelled = qs.cancelToken(t1.id);
    assert.equal(cancelled.token.status, 'cancelled');

    qs.toggleOfficeActive('registrar', false);
    assert.throws(
      () => qs.issueToken({ officeSlug: 'registrar', serviceId: reg.services[0].id }),
      (err) => err instanceof AppError && err.code === 'OFFICE_PAUSED'
    );
  });

  it('adds and deletes counters both after completion and before completion', () => {
    const added = qs.addCounterToOffice('registrar', { name: 'Counter 3' });
    assert.equal(added.counter.name, 'Counter 3');
    assert.equal(added.snapshot.counters.length, 3);

    const certSvc = added.snapshot.services[0];
    const t1 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id });
    const t2 = qs.issueToken({ officeSlug: 'registrar', serviceId: certSvc.id });

    // Call t1 on Counter 3, complete it, then delete Counter 3 after completion
    qs.callNextToken({ officeSlug: 'registrar', counterId: added.counter.id });
    qs.completeToken(t1.id);
    const delAfter = qs.deleteCounter('registrar', added.counter.id);
    assert.deepEqual(delAfter.requeuedTokenCodes, []);
    assert.equal(delAfter.snapshot.counters.length, 2);
    assert.equal(qs.getTokenStatus(t1.id).status, 'completed');

    // Call t2 on Counter 1, then delete Counter 1 BEFORE completion -> t2 returns to waiting
    const counter1 = delAfter.snapshot.counters[0];
    qs.callNextToken({ officeSlug: 'registrar', counterId: counter1.id });
    assert.equal(qs.getTokenStatus(t2.id).status, 'called');

    const delBefore = qs.deleteCounter('registrar', counter1.id);
    assert.deepEqual(delBefore.requeuedTokenCodes, ['C-002']);
    const t2After = qs.getTokenStatus(t2.id);
    assert.equal(t2After.status, 'waiting');
    assert.equal(t2After.counter, null);
    assert.equal(t2After.position, 1);
  });
});

function decodeQrMatrixForTest(modules, size) {
  const version = (size - 17) / 4;
  assert.equal(Number.isInteger(version), true);
  assert.equal(modules[size - 8][8], 1, 'Dark module at (4V+9, 8) must be 1');

  // Read Copy 1 format bits (bit 0 at [0][8] .. bit 14 at [8][0])
  let fmt1 = 0;
  for (let i = 0; i <= 5; i++) fmt1 |= modules[i][8] << i;
  fmt1 |= modules[7][8] << 6;
  fmt1 |= modules[8][8] << 7;
  fmt1 |= modules[8][7] << 8;
  for (let i = 9; i < 15; i++) fmt1 |= modules[8][14 - i] << i;

  // Read Copy 2 format bits (bit 0 at [8][size-1] .. bit 14 at [size-1][8])
  let fmt2 = 0;
  for (let i = 0; i < 8; i++) fmt2 |= modules[8][size - 1 - i] << i;
  for (let i = 8; i < 15; i++) fmt2 |= modules[size - 15 + i][8] << i;

  assert.equal(fmt1, fmt2, 'Both format information copies must match');

  const unmaskedFmt = fmt1 ^ 0x5412;
  // Verify BCH(15, 5) remainder == 0
  let rem = unmaskedFmt;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) rem ^= 0x537 << (i - 10);
  }
  assert.equal(rem, 0, 'Format BCH check must be zero');

  const eccBits = (unmaskedFmt >> 13) & 0b11;
  assert.equal(eccBits, 0b00, 'ECC Level M must be 00');
  const mask = (unmaskedFmt >> 10) & 0b111;

  // Build function-module map independently per ISO/IEC 18004
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const markRect = (r0, c0, h, w) => {
    for (let r = r0; r < r0 + h; r++) {
      for (let c = c0; c < c0 + w; c++) {
        if (r >= 0 && r < size && c >= 0 && c < size) isFunc[r][c] = 1;
      }
    }
  };
  markRect(0, 0, 9, 9); // top-left finder + separator + format
  markRect(0, size - 8, 9, 8); // top-right finder + separator + format
  markRect(size - 8, 0, 8, 9); // bottom-left finder + separator + dark module + format
  for (let i = 8; i < size - 8; i++) {
    isFunc[6][i] = 1;
    isFunc[i][6] = 1;
  }
  const alignTable = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  ];
  for (const r of alignTable[version]) {
    for (const c of alignTable[version]) {
      if ((r === 6 && c === 6) || (r === 6 && c === size - 7) || (r === size - 7 && c === 6)) continue;
      markRect(r - 2, c - 2, 5, 5);
    }
  }
  if (version >= 7) {
    markRect(0, size - 11, 6, 3);
    markRect(size - 11, 0, 3, 6);
  }

  const maskFn = (r, c) => {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  };

  // Extract bit stream in ISO zig-zag order
  const bits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          bits.push(modules[r][c] ^ (maskFn(r, c) ? 1 : 0));
        }
      }
    }
    upward = !upward;
  }

  const codewords = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }

  // De-interleave data codewords for Level M V1-V10
  const groupsTable = [
    null,
    [[1, 16, 10]],
    [[1, 28, 16]],
    [[1, 44, 26]],
    [[2, 32, 18]],
    [[2, 43, 24]],
    [[4, 27, 16]],
    [[4, 31, 18]],
    [[2, 38, 22], [2, 39, 22]],
    [[3, 36, 22], [2, 37, 22]],
    [[4, 43, 26], [1, 44, 26]],
  ];
  const groups = groupsTable[version];
  const blockLengths = [];
  for (const [cnt, dataLen] of groups) {
    for (let i = 0; i < cnt; i++) blockLengths.push(dataLen);
  }
  const blocks = blockLengths.map(() => []);
  const maxLen = Math.max(...blockLengths);
  let cwIdx = 0;
  for (let i = 0; i < maxLen; i++) {
    for (let b = 0; b < blocks.length; b++) {
      if (i < blockLengths[b]) blocks[b].push(codewords[cwIdx++]);
    }
  }
  const dataBytes = blocks.flat();
  const dataBits = [];
  for (const byte of dataBytes) {
    for (let i = 7; i >= 0; i--) dataBits.push((byte >> i) & 1);
  }
  const readBits = (offset, len) => {
    let v = 0;
    for (let i = 0; i < len; i++) v = (v << 1) | dataBits[offset + i];
    return v;
  };
  const mode = readBits(0, 4);
  assert.equal(mode, 0b0100, 'Expected Byte mode (0100)');
  const countLen = version <= 9 ? 8 : 16;
  const charCount = readBits(4, countLen);
  const out = new Uint8Array(charCount);
  let bitPos = 4 + countLen;
  for (let i = 0; i < charCount; i++) {
    out[i] = readBits(bitPos, 8);
    bitPos += 8;
  }
  return new TextDecoder().decode(out);
}

describe('QR Code generator', () => {
  it('generates valid ISO/IEC 18004 scannable QR codes across versions and URLs', () => {
    const payloads = [
      'http://localhost:3000/join/registrar',
      'http://192.168.1.42:3000/join/admissions',
      'https://campus.example.edu/join/admissions-and-scholarships?utm_source=poster',
      'https://campus.example.edu/join/' + 'x'.repeat(160), // Version 10
    ];

    for (const payload of payloads) {
      const { size, modules } = generateQrMatrix(payload);
      assert.ok(size >= 21);
      // Finder pattern checks
      assert.equal(modules[0][0], 1);
      assert.equal(modules[3][3], 1);
      assert.equal(modules[1][1], 0);
      // Full ISO/IEC 18004 round-trip decode check
      const decoded = decodeQrMatrixForTest(modules, size);
      assert.equal(decoded, payload);
    }

    const svg = generateQrSvg('https://campus.example.edu/join/admissions-and-scholarships');
    assert.ok(svg.startsWith('<svg'));
    assert.ok(svg.includes('<path d="M'));
    assert.ok(svg.endsWith('</svg>'));
  });
});

describe('HTTP API & real-time SSE integration', () => {
  let app;
  let baseUrl;

  beforeEach(async () => {
    app = createApp({ dbPath: ':memory:', seed: true, withSampleTokens: false });
    await new Promise((resolve) => {
      app.server.listen(0, '127.0.0.1', () => {
        const addr = app.server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    await app.close();
  });

  it('runs full HTTP flow and pushes live SSE turn alerts to student token watcher', async () => {
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);

    const { offices } = await fetch(`${baseUrl}/api/offices`).then((r) => r.json());
    const registrar = offices.find((o) => o.slug === 'registrar');
    assert.ok(registrar);

    // QR SVG endpoint
    const qrRes = await fetch(`${baseUrl}/api/qr?text=${encodeURIComponent(`${baseUrl}/join/registrar`)}`);
    assert.equal(qrRes.status, 200);
    assert.match(qrRes.headers.get('content-type'), /image\/svg\+xml/);

    // Network info endpoint for LAN QR URLs
    const netRes = await fetch(`${baseUrl}/api/network`).then((r) => r.json());
    assert.ok(Array.isArray(netRes.lanIps));
    assert.match(netRes.suggestedOrigin, /^http:\/\//);

    // Student joins queue
    const joinRes = await fetch(`${baseUrl}/api/offices/registrar/tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        serviceId: registrar.services[0].id,
        visitorName: 'Neha Rao',
        visitorRef: '23CS101',
      }),
    });
    assert.equal(joinRes.status, 201);
    const { token } = await joinRes.json();
    assert.equal(token.token_code, 'C-001');
    assert.equal(token.status, 'waiting');

    // Open SSE stream for student token
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/events?token=${encodeURIComponent(token.id)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Helper to read until a specific token status arrives on SSE
    let buffer = '';
    const waitForTokenStatus = async (expectedStatus) => {
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE stream closed unexpectedly');
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() || '';
        for (const block of blocks) {
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!dataLine) continue;
          const payload = JSON.parse(dataLine.slice(6));
          if (payload.status === expectedStatus) return payload;
        }
      }
    };

    const initialEvent = await waitForTokenStatus('waiting');
    assert.equal(initialEvent.token_code, 'C-001');

    // Staff calls next token
    const callRes = await fetch(`${baseUrl}/api/offices/registrar/call-next`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ counterId: registrar.counters[0].id }),
    });
    assert.equal(callRes.status, 200);

    // Student SSE stream receives 'called' update immediately!
    const calledEvent = await waitForTokenStatus('called');
    assert.equal(calledEvent.status, 'called');
    assert.equal(calledEvent.counter.name, 'Counter 1');

    sseAbort.abort();
  });

  it('supports adding/deleting office counters and deleting an office via HTTP API', async () => {
    // Add Counter 3 to registrar
    const addRes = await fetch(`${baseUrl}/api/offices/registrar/counters`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Counter 3' }),
    });
    assert.equal(addRes.status, 201);
    const added = await addRes.json();
    assert.equal(added.counter.name, 'Counter 3');

    // Delete Counter 3
    const delCounterRes = await fetch(
      `${baseUrl}/api/offices/registrar/counters/${added.counter.id}`,
      { method: 'DELETE' }
    );
    assert.equal(delCounterRes.status, 200);
    const delCounterData = await delCounterRes.json();
    assert.equal(delCounterData.deletedCounterId, added.counter.id);
    assert.equal(delCounterData.snapshot.counters.length, 2);

    // Delete an office
    const delOfficeRes = await fetch(`${baseUrl}/api/offices/admissions`, { method: 'DELETE' });
    assert.equal(delOfficeRes.status, 200);
    const delOfficeData = await delOfficeRes.json();
    assert.equal(delOfficeData.deletedSlug, 'admissions');
    assert.equal(delOfficeData.offices.some((o) => o.slug === 'admissions'), false);
  });
});
