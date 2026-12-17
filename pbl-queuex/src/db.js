import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function createDatabase(dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'queuex.db')) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS offices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      office_id INTEGER NOT NULL REFERENCES offices(id) ON DELETE CASCADE,
      code_prefix TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      avg_service_seconds INTEGER NOT NULL DEFAULT 240,
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(office_id, code_prefix)
    );

    CREATE TABLE IF NOT EXISTS counters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      office_id INTEGER NOT NULL REFERENCES offices(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      staff_name TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS tokens (
      id TEXT PRIMARY KEY,
      office_id INTEGER NOT NULL REFERENCES offices(id) ON DELETE CASCADE,
      service_id INTEGER NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      counter_id INTEGER REFERENCES counters(id) ON DELETE SET NULL,
      seq_date TEXT NOT NULL,
      seq_num INTEGER NOT NULL,
      token_code TEXT NOT NULL,
      visitor_name TEXT NOT NULL DEFAULT '',
      visitor_ref TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('waiting', 'called', 'serving', 'skipped', 'completed', 'cancelled')),
      recall_count INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      called_at INTEGER,
      serving_at INTEGER,
      completed_at INTEGER,
      UNIQUE(office_id, service_id, seq_date, seq_num)
    );

    CREATE INDEX IF NOT EXISTS idx_tokens_office_status ON tokens(office_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_tokens_seq_date ON tokens(office_id, seq_date, seq_num);

    CREATE TABLE IF NOT EXISTS token_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
      event_type TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      details TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_token_events_token ON token_events(token_id, created_at);
  `);

  return db;
}
