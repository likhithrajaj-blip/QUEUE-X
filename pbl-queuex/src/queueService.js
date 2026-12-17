import crypto from 'node:crypto';

export class AppError extends Error {
  constructor(message, statusCode = 400, code = 'BAD_REQUEST') {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function formatDateKey(timestampMs = Date.now()) {
  const d = new Date(timestampMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function formatTokenCode(prefix, seqNum) {
  return `${prefix}-${String(seqNum).padStart(3, '0')}`;
}

function slugify(text) {
  return String(text || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export class QueueService {
  constructor(db, nowFn = () => Date.now()) {
    this.db = db;
    this.now = nowFn;
  }

  _withTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction wasn't active
      }
      throw err;
    }
  }

  _logEvent(tokenId, eventType, actor = 'system', details = '') {
    this.db
      .prepare(
        `INSERT INTO token_events (token_id, event_type, actor, details, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(tokenId, eventType, actor, details, this.now());
  }

  _getOfficeRowBySlug(slug) {
    const office = this.db.prepare('SELECT * FROM offices WHERE slug = ?').get(slug);
    if (!office) {
      throw new AppError(`Office "${slug}" not found`, 404, 'OFFICE_NOT_FOUND');
    }
    return office;
  }

  _getOfficeRowById(id) {
    const office = this.db.prepare('SELECT * FROM offices WHERE id = ?').get(id);
    if (!office) {
      throw new AppError('Office not found', 404, 'OFFICE_NOT_FOUND');
    }
    return office;
  }

  _getEffectiveServiceSeconds(officeId, serviceId) {
    const service = this.db
      .prepare('SELECT avg_service_seconds FROM services WHERE id = ? AND office_id = ?')
      .get(serviceId, officeId);
    const defaultSec = service ? service.avg_service_seconds : 240;

    const recent = this.db
      .prepare(
        `SELECT COALESCE(serving_at, called_at) AS start_ts, completed_at
         FROM tokens
         WHERE office_id = ? AND service_id = ? AND status = 'completed'
           AND completed_at IS NOT NULL AND COALESCE(serving_at, called_at) IS NOT NULL
         ORDER BY completed_at DESC
         LIMIT 10`
      )
      .all(officeId, serviceId);

    const durations = recent
      .map((r) => Math.round((r.completed_at - r.start_ts) / 1000))
      .filter((sec) => sec >= 15 && sec <= 3600);

    if (durations.length === 0) {
      return defaultSec;
    }
    const observedAvg = durations.reduce((a, b) => a + b, 0) / durations.length;
    // Smooth blend between default prior and observed live rate as samples accumulate
    const weight = Math.min(1, durations.length / 5);
    return Math.round(defaultSec * (1 - weight) + observedAvg * weight);
  }

  _getActiveCounterCount(officeId) {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM counters WHERE office_id = ? AND is_active = 1')
      .get(officeId);
    return Math.max(1, row ? row.cnt : 1);
  }

  listOfficesWithStats() {
    const offices = this.db
      .prepare('SELECT * FROM offices ORDER BY id ASC')
      .all();

    return offices.map((office) => {
      const services = this.db
        .prepare('SELECT * FROM services WHERE office_id = ? ORDER BY id ASC')
        .all(office.id);
      const counters = this.db
        .prepare('SELECT * FROM counters WHERE office_id = ? ORDER BY id ASC')
        .all(office.id);

      const waitingRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM tokens WHERE office_id = ? AND status = 'waiting'`)
        .get(office.id);
      const waitingCount = waitingRow ? waitingRow.cnt : 0;

      const activeServing = this.db
        .prepare(
          `SELECT t.id, t.token_code, t.status, t.called_at, c.name AS counter_name, s.name AS service_name
           FROM tokens t
           LEFT JOIN counters c ON c.id = t.counter_id
           JOIN services s ON s.id = t.service_id
           WHERE t.office_id = ? AND t.status IN ('called', 'serving')
           ORDER BY t.called_at DESC`
        )
        .all(office.id);

      const today = formatDateKey(this.now());
      const servedTodayRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM tokens
           WHERE office_id = ? AND seq_date = ? AND status = 'completed'`
        )
        .get(office.id, today);

      const avgSec = services.length > 0
        ? Math.round(
            services.reduce((acc, s) => acc + this._getEffectiveServiceSeconds(office.id, s.id), 0) /
              services.length
          )
        : 240;
      const counterCount = Math.max(1, counters.filter((c) => c.is_active === 1).length);
      const estimatedWaitSeconds = waitingCount === 0
        ? 0
        : Math.round((waitingCount * avgSec) / counterCount);

      return {
        ...office,
        is_active: Boolean(office.is_active),
        services: services.map((s) => ({
          ...s,
          is_active: Boolean(s.is_active),
          effective_service_seconds: this._getEffectiveServiceSeconds(office.id, s.id),
        })),
        counters: counters.map((c) => ({ ...c, is_active: Boolean(c.is_active) })),
        stats: {
          waitingCount,
          servedToday: servedTodayRow ? servedTodayRow.cnt : 0,
          activeServing,
          estimatedWaitSeconds,
        },
      };
    });
  }

  createOffice({ name, slug, location = '', description = '', services = [], counters = ['Counter 1'] }) {
    if (!name || !String(name).trim()) {
      throw new AppError('Office name is required');
    }
    const cleanSlug = slugify(slug || name);
    if (!cleanSlug) {
      throw new AppError('A valid office slug is required');
    }

    return this._withTransaction(() => {
      const existing = this.db.prepare('SELECT id FROM offices WHERE slug = ?').get(cleanSlug);
      if (existing) {
        throw new AppError(`An office with slug "${cleanSlug}" already exists`, 409, 'DUPLICATE_OFFICE');
      }

      const info = this.db
        .prepare(
          `INSERT INTO offices (slug, name, location, description, is_active, created_at)
           VALUES (?, ?, ?, ?, 1, ?)`
        )
        .run(cleanSlug, name.trim(), location.trim(), description.trim(), this.now());
      const officeId = Number(info.lastInsertRowid);

      const serviceList = services.length > 0
        ? services
        : [{ code_prefix: 'G', name: 'General Inquiry', description: 'Standard service desk', avg_service_seconds: 240 }];

      for (const svc of serviceList) {
        const prefix = String(svc.code_prefix || 'G').trim().toUpperCase().slice(0, 3);
        this.db
          .prepare(
            `INSERT INTO services (office_id, code_prefix, name, description, avg_service_seconds, is_active)
             VALUES (?, ?, ?, ?, ?, 1)`
          )
          .run(
            officeId,
            prefix,
            String(svc.name || 'General Service').trim(),
            String(svc.description || '').trim(),
            Number(svc.avg_service_seconds) || 240
          );
      }

      const counterList = counters.length > 0 ? counters : ['Counter 1'];
      for (const counterName of counterList) {
        this.db
          .prepare(`INSERT INTO counters (office_id, name, staff_name, is_active) VALUES (?, ?, '', 1)`)
          .run(officeId, String(counterName).trim());
      }

      return this.getOfficeQueueSnapshot(cleanSlug);
    });
  }

  addServiceToOffice(officeSlug, { code_prefix, name, description = '', avg_service_seconds = 240 }) {
    const office = this._getOfficeRowBySlug(officeSlug);
    const prefix = String(code_prefix || '').trim().toUpperCase().slice(0, 3);
    if (!prefix || !name || !String(name).trim()) {
      throw new AppError('Service prefix and name are required');
    }
    const existing = this.db
      .prepare('SELECT id FROM services WHERE office_id = ? AND code_prefix = ?')
      .get(office.id, prefix);
    if (existing) {
      throw new AppError(`Service prefix "${prefix}" already exists in this office`, 409);
    }
    const info = this.db
      .prepare(
        `INSERT INTO services (office_id, code_prefix, name, description, avg_service_seconds, is_active)
         VALUES (?, ?, ?, ?, ?, 1)`
      )
      .run(office.id, prefix, name.trim(), description.trim(), Math.max(30, Number(avg_service_seconds) || 240));
    return this.db.prepare('SELECT * FROM services WHERE id = ?').get(Number(info.lastInsertRowid));
  }

  toggleOfficeActive(officeSlug, isActive) {
    const office = this._getOfficeRowBySlug(officeSlug);
    this.db.prepare('UPDATE offices SET is_active = ? WHERE id = ?').run(isActive ? 1 : 0, office.id);
    return this.getOfficeQueueSnapshot(officeSlug);
  }

  addCounterToOffice(officeSlug, { name, staffName = '' }) {
    return this._withTransaction(() => {
      const office = this._getOfficeRowBySlug(officeSlug);
      const cleanName = String(name || '').trim();
      if (!cleanName) {
        throw new AppError('Counter name is required');
      }
      const existing = this.db
        .prepare('SELECT id FROM counters WHERE office_id = ? AND LOWER(name) = LOWER(?)')
        .get(office.id, cleanName);
      if (existing) {
        throw new AppError(`Counter "${cleanName}" already exists in this office`, 409, 'DUPLICATE_COUNTER');
      }
      const info = this.db
        .prepare(`INSERT INTO counters (office_id, name, staff_name, is_active) VALUES (?, ?, ?, 1)`)
        .run(office.id, cleanName.slice(0, 40), String(staffName || '').trim().slice(0, 60));
      const counter = this.db.prepare('SELECT * FROM counters WHERE id = ?').get(Number(info.lastInsertRowid));
      return {
        counter: { ...counter, is_active: Boolean(counter.is_active) },
        snapshot: this.getOfficeQueueSnapshot(officeSlug),
      };
    });
  }

  deleteCounter(officeSlug, counterId, actor = 'staff') {
    return this._withTransaction(() => {
      const office = this._getOfficeRowBySlug(officeSlug);
      const counter = this.db
        .prepare('SELECT * FROM counters WHERE id = ? AND office_id = ?')
        .get(Number(counterId), office.id);
      if (!counter) {
        throw new AppError('Counter not found for this office', 404, 'COUNTER_NOT_FOUND');
      }

      // If deleted before completion, return any active token at this counter to the waiting line
      const activeTokens = this.db
        .prepare(
          `SELECT id, token_code FROM tokens
           WHERE office_id = ? AND counter_id = ? AND status IN ('called', 'serving')`
        )
        .all(office.id, counter.id);

      for (const tok of activeTokens) {
        this.db
          .prepare(
            `UPDATE tokens
             SET status = 'waiting', counter_id = NULL, called_at = NULL, serving_at = NULL
             WHERE id = ?`
          )
          .run(tok.id);
        this._logEvent(
          tok.id,
          'RETURNED_TO_QUEUE',
          actor,
          `${counter.name} was deleted before completion; token returned to waiting line`
        );
      }

      this.db.prepare('DELETE FROM counters WHERE id = ? AND office_id = ?').run(counter.id, office.id);

      return {
        deletedCounterId: counter.id,
        deletedCounterName: counter.name,
        requeuedTokenCodes: activeTokens.map((t) => t.token_code),
        snapshot: this.getOfficeQueueSnapshot(officeSlug),
      };
    });
  }

  deleteOffice(officeSlug) {
    return this._withTransaction(() => {
      const office = this._getOfficeRowBySlug(officeSlug);
      this.db.prepare('DELETE FROM offices WHERE id = ?').run(office.id);
      return {
        deletedSlug: officeSlug,
        deletedName: office.name,
        offices: this.listOfficesWithStats(),
      };
    });
  }

  issueToken({ officeSlug, serviceId, visitorName = '', visitorRef = '', notes = '' }) {
    return this._withTransaction(() => {
      const office = this._getOfficeRowBySlug(officeSlug);
      if (!office.is_active) {
        throw new AppError('This office queue is currently paused or closed', 400, 'OFFICE_PAUSED');
      }

      const service = this.db
        .prepare('SELECT * FROM services WHERE id = ? AND office_id = ? AND is_active = 1')
        .get(Number(serviceId), office.id);
      if (!service) {
        throw new AppError('Selected service is not available for this office', 404, 'SERVICE_NOT_FOUND');
      }

      const ts = this.now();
      const seqDate = formatDateKey(ts);
      const maxRow = this.db
        .prepare(
          `SELECT COALESCE(MAX(seq_num), 0) AS max_seq
           FROM tokens
           WHERE office_id = ? AND service_id = ? AND seq_date = ?`
        )
        .get(office.id, service.id, seqDate);

      const seqNum = (maxRow ? maxRow.max_seq : 0) + 1;
      const tokenCode = formatTokenCode(service.code_prefix, seqNum);
      const tokenId = crypto.randomUUID();

      this.db
        .prepare(
          `INSERT INTO tokens (
            id, office_id, service_id, counter_id, seq_date, seq_num, token_code,
            visitor_name, visitor_ref, notes, status, recall_count, created_at
          ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 'waiting', 0, ?)`
        )
        .run(
          tokenId,
          office.id,
          service.id,
          seqDate,
          seqNum,
          tokenCode,
          String(visitorName || '').trim().slice(0, 80),
          String(visitorRef || '').trim().slice(0, 40),
          String(notes || '').trim().slice(0, 200),
          ts
        );

      this._logEvent(tokenId, 'ISSUED', 'visitor', `Token ${tokenCode} issued for ${service.name}`);
      return this.getTokenStatus(tokenId);
    });
  }

  getTokenStatus(tokenId) {
    const row = this.db
      .prepare(
        `SELECT t.*, o.slug AS office_slug, o.name AS office_name, o.location AS office_location,
                s.name AS service_name, s.code_prefix AS service_prefix, s.avg_service_seconds,
                c.name AS counter_name, c.staff_name AS counter_staff
         FROM tokens t
         JOIN offices o ON o.id = t.office_id
         JOIN services s ON s.id = t.service_id
         LEFT JOIN counters c ON c.id = t.counter_id
         WHERE t.id = ?`
      )
      .get(tokenId);

    if (!row) {
      throw new AppError('Token not found', 404, 'TOKEN_NOT_FOUND');
    }

    let aheadCount = 0;
    let position = 0;
    let estimatedWaitSeconds = 0;

    const effectiveSec = this._getEffectiveServiceSeconds(row.office_id, row.service_id);
    const activeCounters = this._getActiveCounterCount(row.office_id);

    if (row.status === 'waiting') {
      const aheadRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM tokens
           WHERE office_id = ? AND status = 'waiting'
             AND (created_at < ? OR (created_at = ? AND rowid < (SELECT rowid FROM tokens WHERE id = ?)))`
        )
        .get(row.office_id, row.created_at, row.created_at, row.id);
      aheadCount = aheadRow ? aheadRow.cnt : 0;
      position = aheadCount + 1;

      // Check if any counter is currently busy to account for remaining service time
      const busyCountRow = this.db
        .prepare(`SELECT COUNT(*) AS cnt FROM tokens WHERE office_id = ? AND status IN ('called', 'serving')`)
        .get(row.office_id);
      const busyCount = busyCountRow ? busyCountRow.cnt : 0;
      const slotsAhead = aheadCount + (busyCount >= activeCounters ? 1 : 0);
      estimatedWaitSeconds = Math.max(30, Math.round((slotsAhead * effectiveSec) / activeCounters));
    }

    const currentlyServing = this.db
      .prepare(
        `SELECT t.id, t.token_code, t.status, t.called_at, c.name AS counter_name, s.name AS service_name
         FROM tokens t
         LEFT JOIN counters c ON c.id = t.counter_id
         JOIN services s ON s.id = t.service_id
         WHERE t.office_id = ? AND t.status IN ('called', 'serving')
         ORDER BY t.called_at DESC`
      )
      .all(row.office_id);

    const waitingTotalRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM tokens WHERE office_id = ? AND status = 'waiting'`)
      .get(row.office_id);

    const events = this.db
      .prepare(`SELECT event_type, actor, details, created_at FROM token_events WHERE token_id = ? ORDER BY created_at DESC LIMIT 10`)
      .all(row.id);

    return {
      id: row.id,
      token_code: row.token_code,
      status: row.status,
      recall_count: row.recall_count,
      visitor_name: row.visitor_name,
      visitor_ref: row.visitor_ref,
      notes: row.notes,
      created_at: row.created_at,
      called_at: row.called_at,
      serving_at: row.serving_at,
      completed_at: row.completed_at,
      position,
      aheadCount,
      waitingTotal: waitingTotalRow ? waitingTotalRow.cnt : 0,
      estimatedWaitSeconds,
      office: {
        id: row.office_id,
        slug: row.office_slug,
        name: row.office_name,
        location: row.office_location,
      },
      service: {
        id: row.service_id,
        code_prefix: row.service_prefix,
        name: row.service_name,
        effective_service_seconds: effectiveSec,
      },
      counter: row.counter_id
        ? { id: row.counter_id, name: row.counter_name, staff_name: row.counter_staff }
        : null,
      currentlyServing,
      events,
    };
  }

  callNextToken({ officeSlug, counterId, serviceId = null, actor = 'staff' }) {
    return this._withTransaction(() => {
      const office = this._getOfficeRowBySlug(officeSlug);

      let counter;
      if (counterId) {
        counter = this.db
          .prepare('SELECT * FROM counters WHERE id = ? AND office_id = ? AND is_active = 1')
          .get(Number(counterId), office.id);
        if (!counter) {
          throw new AppError('Counter not found for this office', 404, 'COUNTER_NOT_FOUND');
        }
      } else {
        counter = this.db
          .prepare('SELECT * FROM counters WHERE office_id = ? AND is_active = 1 ORDER BY id ASC LIMIT 1')
          .get(office.id);
        if (!counter) {
          throw new AppError('No active counters configured for this office', 400, 'NO_COUNTERS');
        }
      }

      const activeAtCounter = this.db
        .prepare(
          `SELECT id, token_code FROM tokens
           WHERE office_id = ? AND counter_id = ? AND status IN ('called', 'serving')`
        )
        .get(office.id, counter.id);

      if (activeAtCounter) {
        throw new AppError(
          `${counter.name} is currently handling ${activeAtCounter.token_code}. Complete or skip it before calling the next token.`,
          409,
          'COUNTER_BUSY'
        );
      }

      let nextToken;
      if (serviceId) {
        nextToken = this.db
          .prepare(
            `SELECT * FROM tokens
             WHERE office_id = ? AND service_id = ? AND status = 'waiting'
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`
          )
          .get(office.id, Number(serviceId));
      } else {
        nextToken = this.db
          .prepare(
            `SELECT * FROM tokens
             WHERE office_id = ? AND status = 'waiting'
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`
          )
          .get(office.id);
      }

      if (!nextToken) {
        throw new AppError('No waiting visitors in the queue', 404, 'QUEUE_EMPTY');
      }

      const ts = this.now();
      this.db
        .prepare(
          `UPDATE tokens
           SET status = 'called', counter_id = ?, called_at = ?
           WHERE id = ?`
        )
        .run(counter.id, ts, nextToken.id);

      this._logEvent(nextToken.id, 'CALLED', actor, `Called to ${counter.name}`);
      return {
        calledToken: this.getTokenStatus(nextToken.id),
        snapshot: this.getOfficeQueueSnapshot(officeSlug),
      };
    });
  }

  startServingToken(tokenId, actor = 'staff') {
    return this._withTransaction(() => {
      const token = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId);
      if (!token) throw new AppError('Token not found', 404, 'TOKEN_NOT_FOUND');
      if (token.status !== 'called') {
        throw new AppError(`Cannot mark token as serving from status "${token.status}"`, 409, 'INVALID_TRANSITION');
      }
      const ts = this.now();
      this.db
        .prepare(`UPDATE tokens SET status = 'serving', serving_at = ? WHERE id = ?`)
        .run(ts, token.id);
      this._logEvent(token.id, 'SERVING', actor, 'Visitor arrived at counter');
      const office = this._getOfficeRowById(token.office_id);
      return {
        token: this.getTokenStatus(token.id),
        snapshot: this.getOfficeQueueSnapshot(office.slug),
      };
    });
  }

  completeToken(tokenId, actor = 'staff') {
    return this._withTransaction(() => {
      const token = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId);
      if (!token) throw new AppError('Token not found', 404, 'TOKEN_NOT_FOUND');
      if (!['called', 'serving'].includes(token.status)) {
        throw new AppError(`Only active tokens can be completed (current: "${token.status}")`, 409, 'INVALID_TRANSITION');
      }
      const ts = this.now();
      this.db
        .prepare(`UPDATE tokens SET status = 'completed', completed_at = ? WHERE id = ?`)
        .run(ts, token.id);
      this._logEvent(token.id, 'COMPLETED', actor, 'Service completed');
      const office = this._getOfficeRowById(token.office_id);
      return {
        token: this.getTokenStatus(token.id),
        snapshot: this.getOfficeQueueSnapshot(office.slug),
      };
    });
  }

  skipToken(tokenId, actor = 'staff') {
    return this._withTransaction(() => {
      const token = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId);
      if (!token) throw new AppError('Token not found', 404, 'TOKEN_NOT_FOUND');
      if (!['waiting', 'called', 'serving'].includes(token.status)) {
        throw new AppError(`Cannot skip token in status "${token.status}"`, 409, 'INVALID_TRANSITION');
      }
      this.db
        .prepare(`UPDATE tokens SET status = 'skipped', counter_id = NULL WHERE id = ?`)
        .run(token.id);
      this._logEvent(token.id, 'SKIPPED', actor, 'Marked absent / skipped');
      const office = this._getOfficeRowById(token.office_id);
      return {
        token: this.getTokenStatus(token.id),
        snapshot: this.getOfficeQueueSnapshot(office.slug),
      };
    });
  }

  recallToken(tokenId, counterId = null, actor = 'staff') {
    return this._withTransaction(() => {
      const token = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId);
      if (!token) throw new AppError('Token not found', 404, 'TOKEN_NOT_FOUND');
      if (!['called', 'skipped'].includes(token.status)) {
        throw new AppError(`Only called or skipped tokens can be recalled (current: "${token.status}")`, 409, 'INVALID_TRANSITION');
      }

      let targetCounterId = token.counter_id;
      if (counterId) {
        const c = this.db
          .prepare('SELECT * FROM counters WHERE id = ? AND office_id = ? AND is_active = 1')
          .get(Number(counterId), token.office_id);
        if (!c) throw new AppError('Counter not found', 404, 'COUNTER_NOT_FOUND');
        targetCounterId = c.id;
      } else if (!targetCounterId) {
        const c = this.db
          .prepare('SELECT * FROM counters WHERE office_id = ? AND is_active = 1 ORDER BY id ASC LIMIT 1')
          .get(token.office_id);
        if (!c) throw new AppError('No active counters available', 400, 'NO_COUNTERS');
        targetCounterId = c.id;
      }

      // If recalling a skipped token to a counter, make sure counter isn't holding another active token
      if (token.status === 'skipped') {
        const busy = this.db
          .prepare(
            `SELECT token_code FROM tokens
             WHERE office_id = ? AND counter_id = ? AND status IN ('called', 'serving') AND id != ?`
          )
          .get(token.office_id, targetCounterId, token.id);
        if (busy) {
          throw new AppError(
            `Counter is currently handling ${busy.token_code}. Complete or skip it first.`,
            409,
            'COUNTER_BUSY'
          );
        }
      }

      const ts = this.now();
      const nextRecall = token.recall_count + 1;
      this.db
        .prepare(
          `UPDATE tokens
           SET status = 'called', counter_id = ?, called_at = ?, recall_count = ?
           WHERE id = ?`
        )
        .run(targetCounterId, ts, nextRecall, token.id);

      const counterRow = this.db.prepare('SELECT name FROM counters WHERE id = ?').get(targetCounterId);
      this._logEvent(
        token.id,
        'RECALLED',
        actor,
        `Recalled (#${nextRecall}) to ${counterRow ? counterRow.name : 'counter'}`
      );
      const office = this._getOfficeRowById(token.office_id);
      return {
        token: this.getTokenStatus(token.id),
        snapshot: this.getOfficeQueueSnapshot(office.slug),
      };
    });
  }

  cancelToken(tokenId, actor = 'visitor') {
    return this._withTransaction(() => {
      const token = this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(tokenId);
      if (!token) throw new AppError('Token not found', 404, 'TOKEN_NOT_FOUND');
      if (!['waiting', 'skipped'].includes(token.status)) {
        throw new AppError(`Cannot cancel token in status "${token.status}"`, 409, 'INVALID_TRANSITION');
      }
      this.db
        .prepare(`UPDATE tokens SET status = 'cancelled', counter_id = NULL WHERE id = ?`)
        .run(token.id);
      this._logEvent(token.id, 'CANCELLED', actor, 'Visitor left queue / token cancelled');
      const office = this._getOfficeRowById(token.office_id);
      return {
        token: this.getTokenStatus(token.id),
        snapshot: this.getOfficeQueueSnapshot(office.slug),
      };
    });
  }

  getOfficeQueueSnapshot(officeSlug) {
    const office = this._getOfficeRowBySlug(officeSlug);
    const services = this.db
      .prepare('SELECT * FROM services WHERE office_id = ? ORDER BY id ASC')
      .all(office.id)
      .map((s) => ({
        ...s,
        is_active: Boolean(s.is_active),
        effective_service_seconds: this._getEffectiveServiceSeconds(office.id, s.id),
      }));

    const counters = this.db
      .prepare('SELECT * FROM counters WHERE office_id = ? ORDER BY id ASC')
      .all(office.id)
      .map((c) => ({ ...c, is_active: Boolean(c.is_active) }));

    const activeCounters = Math.max(1, counters.filter((c) => c.is_active).length);

    const active = this.db
      .prepare(
        `SELECT t.*, s.name AS service_name, s.code_prefix AS service_prefix, c.name AS counter_name
         FROM tokens t
         JOIN services s ON s.id = t.service_id
         LEFT JOIN counters c ON c.id = t.counter_id
         WHERE t.office_id = ? AND t.status IN ('called', 'serving')
         ORDER BY t.called_at DESC`
      )
      .all(office.id);

    const waitingRaw = this.db
      .prepare(
        `SELECT t.*, s.name AS service_name, s.code_prefix AS service_prefix, s.avg_service_seconds
         FROM tokens t
         JOIN services s ON s.id = t.service_id
         WHERE t.office_id = ? AND t.status = 'waiting'
         ORDER BY t.created_at ASC, t.rowid ASC`
      )
      .all(office.id);

    const waiting = waitingRaw.map((t, idx) => {
      const effectiveSec = this._getEffectiveServiceSeconds(office.id, t.service_id);
      const slotsAhead = idx + (active.length >= activeCounters ? 1 : 0);
      return {
        ...t,
        position: idx + 1,
        estimatedWaitSeconds: Math.max(30, Math.round((slotsAhead * effectiveSec) / activeCounters)),
      };
    });

    const skipped = this.db
      .prepare(
        `SELECT t.*, s.name AS service_name, s.code_prefix AS service_prefix
         FROM tokens t
         JOIN services s ON s.id = t.service_id
         WHERE t.office_id = ? AND t.status = 'skipped'
         ORDER BY t.created_at DESC
         LIMIT 25`
      )
      .all(office.id);

    const completedRecent = this.db
      .prepare(
        `SELECT t.*, s.name AS service_name, s.code_prefix AS service_prefix, c.name AS counter_name
         FROM tokens t
         JOIN services s ON s.id = t.service_id
         LEFT JOIN counters c ON c.id = t.counter_id
         WHERE t.office_id = ? AND t.status = 'completed'
         ORDER BY t.completed_at DESC
         LIMIT 15`
      )
      .all(office.id);

    const today = formatDateKey(this.now());
    const metricsRow = this.db
      .prepare(
        `SELECT
           COUNT(CASE WHEN status = 'completed' AND seq_date = ? THEN 1 END) AS served_today,
           AVG(CASE WHEN status = 'completed' AND seq_date = ? AND called_at IS NOT NULL THEN called_at - created_at END) AS avg_wait_ms,
           AVG(CASE WHEN status = 'completed' AND seq_date = ? AND completed_at IS NOT NULL AND COALESCE(serving_at, called_at) IS NOT NULL THEN completed_at - COALESCE(serving_at, called_at) END) AS avg_service_ms
         FROM tokens
         WHERE office_id = ?`
      )
      .get(today, today, today, office.id);

    return {
      office: {
        ...office,
        is_active: Boolean(office.is_active),
      },
      services,
      counters,
      active,
      waiting,
      skipped,
      completedRecent,
      metrics: {
        waitingCount: waiting.length,
        activeCount: active.length,
        skippedCount: skipped.length,
        servedToday: metricsRow ? metricsRow.served_today : 0,
        avgWaitSeconds: metricsRow && metricsRow.avg_wait_ms ? Math.round(metricsRow.avg_wait_ms / 1000) : 0,
        avgServiceSeconds: metricsRow && metricsRow.avg_service_ms ? Math.round(metricsRow.avg_service_ms / 1000) : 0,
      },
      generatedAt: this.now(),
    };
  }

  getWaitingTokenIdsForOffice(officeSlug) {
    const office = this._getOfficeRowBySlug(officeSlug);
    return this.db
      .prepare(`SELECT id FROM tokens WHERE office_id = ? AND status IN ('waiting', 'called', 'serving', 'skipped')`)
      .all(office.id)
      .map((r) => r.id);
  }
}
