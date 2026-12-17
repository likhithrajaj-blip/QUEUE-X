import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase } from './db.js';
import { AppError, QueueService } from './queueService.js';
import { SseHub } from './sse.js';
import { seedIfEmpty } from './seed.js';
import { generateQrSvg } from './qr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, err) {
  if (err instanceof AppError) {
    return sendJson(res, err.statusCode, { error: err.message, code: err.code });
  }
  console.error('[QueueX Server Error]', err);
  return sendJson(res, 500, { error: 'Internal server error', code: 'INTERNAL_ERROR' });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new AppError('Request body too large', 413, 'PAYLOAD_TOO_LARGE'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new AppError('Invalid JSON payload', 400, 'INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(res, relativePath) {
  const safePath = path.normalize(relativePath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.resolve(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    res.end(content);
  });
}

export function createApp({ dbPath, seed = true, withSampleTokens = true } = {}) {
  const db = createDatabase(dbPath);
  const queueService = new QueueService(db);
  const sseHub = new SseHub();

  if (seed) {
    seedIfEmpty(db, queueService, { withSampleTokens });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method || 'GET';

      // --- API Routes ---
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, { ok: true, timestamp: Date.now() });
      }

      if (pathname === '/api/network' && method === 'GET') {
        const port = url.port || String(server.address()?.port || process.env.PORT || 3000);
        const interfaces = os.networkInterfaces();
        const lanIps = [];
        for (const [ifaceName, addrs] of Object.entries(interfaces)) {
          if (!addrs) continue;
          const lower = ifaceName.toLowerCase();
          const isVirtual = /vethernet|wsl|hyper-v|vmware|virtualbox|docker|loopback/.test(lower);
          for (const info of addrs) {
            if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
              lanIps.push({ address: info.address, interface: ifaceName, isVirtual });
            }
          }
        }
        lanIps.sort((a, b) => Number(a.isVirtual) - Number(b.isVirtual));
        const primaryIp = lanIps[0]?.address || null;
        return sendJson(res, 200, {
          lanIps: lanIps.map((x) => x.address),
          suggestedOrigin: primaryIp ? `http://${primaryIp}:${port}` : url.origin,
        });
      }

      if (pathname === '/api/qr' && method === 'GET') {
        const text = url.searchParams.get('text') || `${url.origin}/join`;
        const svg = generateQrSvg(text, { margin: 4 });
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        return res.end(svg);
      }

      if (pathname === '/api/events' && method === 'GET') {
        const officeSlug = url.searchParams.get('office');
        const tokenId = url.searchParams.get('token');
        if (officeSlug) {
          const snapshot = queueService.getOfficeQueueSnapshot(officeSlug);
          return sseHub.subscribeOffice(officeSlug, res, snapshot);
        }
        if (tokenId) {
          const status = queueService.getTokenStatus(tokenId);
          return sseHub.subscribeToken(tokenId, res, status);
        }
        throw new AppError('Provide either ?office=<slug> or ?token=<id>', 400);
      }

      if (pathname === '/api/offices' && method === 'GET') {
        return sendJson(res, 200, { offices: queueService.listOfficesWithStats() });
      }

      if (pathname === '/api/offices' && method === 'POST') {
        const body = await readJsonBody(req);
        const snapshot = queueService.createOffice(body);
        return sendJson(res, 201, snapshot);
      }

      // /api/offices/:slug/counters/:counterId
      const counterDeleteMatch = pathname.match(/^\/api\/offices\/([a-z0-9-]+)\/counters\/(\d+)$/i);
      if (counterDeleteMatch && method === 'DELETE') {
        const slug = decodeURIComponent(counterDeleteMatch[1]);
        const counterId = Number(counterDeleteMatch[2]);
        const result = queueService.deleteCounter(slug, counterId);
        sseHub.broadcastOfficeUpdate(slug, queueService);
        return sendJson(res, 200, result);
      }

      // /api/offices/:slug/...
      const officeMatch = pathname.match(/^\/api\/offices\/([a-z0-9-]+)(?:\/([a-z-]+))?$/i);
      if (officeMatch) {
        const slug = decodeURIComponent(officeMatch[1]);
        const action = officeMatch[2] || '';

        if (!action && method === 'DELETE') {
          const result = queueService.deleteOffice(slug);
          return sendJson(res, 200, result);
        }

        if (action === 'queue' && method === 'GET') {
          return sendJson(res, 200, queueService.getOfficeQueueSnapshot(slug));
        }

        if (action === 'status' && method === 'PATCH') {
          const body = await readJsonBody(req);
          const snapshot = queueService.toggleOfficeActive(slug, Boolean(body.is_active));
          sseHub.broadcastOfficeUpdate(slug, queueService);
          return sendJson(res, 200, snapshot);
        }

        if (action === 'counters' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = queueService.addCounterToOffice(slug, body);
          sseHub.broadcastOfficeUpdate(slug, queueService);
          return sendJson(res, 201, result);
        }

        if (action === 'services' && method === 'POST') {
          const body = await readJsonBody(req);
          const service = queueService.addServiceToOffice(slug, body);
          sseHub.broadcastOfficeUpdate(slug, queueService);
          return sendJson(res, 201, { service });
        }

        if (action === 'tokens' && method === 'POST') {
          const body = await readJsonBody(req);
          const token = queueService.issueToken({
            officeSlug: slug,
            serviceId: body.serviceId,
            visitorName: body.visitorName,
            visitorRef: body.visitorRef,
            notes: body.notes,
          });
          sseHub.broadcastOfficeUpdate(slug, queueService);
          return sendJson(res, 201, { token });
        }

        if (action === 'call-next' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = queueService.callNextToken({
            officeSlug: slug,
            counterId: body.counterId,
            serviceId: body.serviceId || null,
          });
          sseHub.broadcastOfficeUpdate(slug, queueService);
          return sendJson(res, 200, result);
        }
      }

      // /api/tokens/:id/...
      const tokenMatch = pathname.match(/^\/api\/tokens\/([^/]+)(?:\/([a-z-]+))?$/i);
      if (tokenMatch) {
        const tokenId = decodeURIComponent(tokenMatch[1]);
        const action = tokenMatch[2] || '';

        if (!action && method === 'GET') {
          return sendJson(res, 200, { token: queueService.getTokenStatus(tokenId) });
        }

        if (action === 'serve' && method === 'POST') {
          const result = queueService.startServingToken(tokenId);
          sseHub.broadcastOfficeUpdate(result.token.office.slug, queueService);
          return sendJson(res, 200, result);
        }

        if (action === 'complete' && method === 'POST') {
          const result = queueService.completeToken(tokenId);
          sseHub.broadcastOfficeUpdate(result.token.office.slug, queueService);
          return sendJson(res, 200, result);
        }

        if (action === 'skip' && method === 'POST') {
          const result = queueService.skipToken(tokenId);
          sseHub.broadcastOfficeUpdate(result.token.office.slug, queueService);
          return sendJson(res, 200, result);
        }

        if (action === 'recall' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = queueService.recallToken(tokenId, body.counterId || null);
          sseHub.broadcastOfficeUpdate(result.token.office.slug, queueService);
          return sendJson(res, 200, result);
        }

        if (action === 'cancel' && method === 'POST') {
          const result = queueService.cancelToken(tokenId);
          sseHub.broadcastOfficeUpdate(result.token.office.slug, queueService);
          return sendJson(res, 200, result);
        }
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'API route not found', code: 'NOT_FOUND' });
      }

      // --- Page & Static Routes ---
      if (pathname === '/' && method === 'GET') {
        return serveStaticFile(res, 'index.html');
      }
      if ((pathname === '/join' || pathname.startsWith('/join/')) && method === 'GET') {
        return serveStaticFile(res, 'join.html');
      }
      if (pathname.startsWith('/token/') && method === 'GET') {
        return serveStaticFile(res, 'token.html');
      }
      if (pathname === '/admin' && method === 'GET') {
        return serveStaticFile(res, 'admin.html');
      }
      if ((pathname === '/display' || pathname.startsWith('/display/')) && method === 'GET') {
        return serveStaticFile(res, 'display.html');
      }
      if (pathname === '/qr' && method === 'GET') {
        return serveStaticFile(res, 'qr.html');
      }
      if (pathname === '/demo' && method === 'GET') {
        return serveStaticFile(res, 'demo.html');
      }

      return serveStaticFile(res, pathname.slice(1));
    } catch (err) {
      return sendError(res, err);
    }
  });

  const close = () =>
    new Promise((resolve) => {
      sseHub.close();
      server.close(() => {
        db.close();
        resolve();
      });
    });

  return { server, db, queueService, sseHub, close };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const host = process.env.HOST || '0.0.0.0';
  const { server } = createApp();
  server.listen(port, host, () => {
    console.log(`QueueX server listening on http://localhost:${port}`);
  });
}
