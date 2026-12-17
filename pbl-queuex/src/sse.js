export class SseHub {
  constructor() {
    this.officeClients = new Map(); // slug -> Set<ServerResponse>
    this.tokenClients = new Map();  // tokenId -> Set<ServerResponse>
    this.heartbeat = setInterval(() => this._sendHeartbeats(), 25000);
    this.heartbeat.unref();
  }

  _addClient(map, key, res) {
    if (!map.has(key)) {
      map.set(key, new Set());
    }
    map.get(key).add(res);
  }

  _removeClient(map, key, res) {
    const set = map.get(key);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) map.delete(key);
  }

  subscribeOffice(officeSlug, res, initialPayload) {
    this._initHeaders(res);
    this._addClient(this.officeClients, officeSlug, res);
    if (initialPayload) {
      this._writeEvent(res, 'queue_updated', initialPayload);
    }
    res.on('close', () => {
      this._removeClient(this.officeClients, officeSlug, res);
    });
  }

  subscribeToken(tokenId, res, initialPayload) {
    this._initHeaders(res);
    this._addClient(this.tokenClients, tokenId, res);
    if (initialPayload) {
      this._writeEvent(res, 'token_updated', initialPayload);
    }
    res.on('close', () => {
      this._removeClient(this.tokenClients, tokenId, res);
    });
  }

  broadcastOfficeUpdate(officeSlug, queueService) {
    const officeSubscribers = this.officeClients.get(officeSlug);
    if (officeSubscribers && officeSubscribers.size > 0) {
      try {
        const snapshot = queueService.getOfficeQueueSnapshot(officeSlug);
        for (const res of officeSubscribers) {
          this._writeEvent(res, 'queue_updated', snapshot);
        }
      } catch {
        // Ignore if office missing
      }
    }

    // Push updated position & ETA to any connected student token watchers for this office
    if (this.tokenClients.size > 0) {
      for (const [tokenId, subscribers] of this.tokenClients.entries()) {
        if (subscribers.size === 0) continue;
        try {
          const status = queueService.getTokenStatus(tokenId);
          if (status.office.slug === officeSlug) {
            for (const res of subscribers) {
              this._writeEvent(res, 'token_updated', status);
            }
          }
        } catch {
          // Ignore missing token
        }
      }
    }
  }

  broadcastTokenUpdate(tokenId, status) {
    const subscribers = this.tokenClients.get(tokenId);
    if (!subscribers || subscribers.size === 0) return;
    for (const res of subscribers) {
      this._writeEvent(res, 'token_updated', status);
    }
  }

  _initHeaders(res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
  }

  _writeEvent(res, eventName, data) {
    if (res.writableEnded) return;
    try {
      res.write(`event: ${eventName}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch {
      // Ignore broken socket
    }
  }

  _sendHeartbeats() {
    for (const set of this.officeClients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.write(': ping\n\n');
      }
    }
    for (const set of this.tokenClients.values()) {
      for (const res of set) {
        if (!res.writableEnded) res.write(': ping\n\n');
      }
    }
  }

  close() {
    clearInterval(this.heartbeat);
    for (const set of this.officeClients.values()) {
      for (const res of set) res.end();
    }
    for (const set of this.tokenClients.values()) {
      for (const res of set) res.end();
    }
    this.officeClients.clear();
    this.tokenClients.clear();
  }
}
