import Database from 'better-sqlite3';
import { join } from 'node:path';
import { getDiffityDir } from '@diffity/git';

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) {
    return db;
  }

  const dbPath = join(getDiffityDir(), 'reviews.db');
  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrateDb(db);
  return db;
}

function migrateDb(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_sessions (
      id TEXT PRIMARY KEY,
      ref TEXT NOT NULL,
      head_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS comment_threads (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES review_sessions(id),
      file_path TEXT NOT NULL,
      side TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      anchor_content TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS comments (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES comment_threads(id) ON DELETE CASCADE,
      author_name TEXT NOT NULL,
      author_type TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_threads_session ON comment_threads(session_id);
    CREATE INDEX IF NOT EXISTS idx_comments_thread ON comments(thread_id);

    CREATE TABLE IF NOT EXISTS tours (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES review_sessions(id),
      topic TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'building',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS tour_steps (
      id TEXT PRIMARY KEY,
      tour_id TEXT NOT NULL REFERENCES tours(id) ON DELETE CASCADE,
      sort_order INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      annotation TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_tours_session ON tours(session_id);
    CREATE INDEX IF NOT EXISTS idx_tour_steps_tour ON tour_steps(tour_id);

    CREATE TABLE IF NOT EXISTS pr_review_runs (
      id TEXT PRIMARY KEY,
      pr TEXT NOT NULL,
      head TEXT NOT NULL,
      revision TEXT NOT NULL,
      round INTEGER NOT NULL,
      ranges TEXT,
      UNIQUE (pr, round)
    );

    CREATE TABLE IF NOT EXISTS pr_submissions (
      pr TEXT NOT NULL,
      revision TEXT NOT NULL,
      digest TEXT NOT NULL,
      attempt TEXT,
      drafts TEXT,
      started INTEGER,
      PRIMARY KEY (pr, revision)
    );

    CREATE TABLE IF NOT EXISTS pr_review_drafts (
      id TEXT PRIMARY KEY,
      pr TEXT NOT NULL,
      revision TEXT NOT NULL,
      source TEXT NOT NULL,
      anchor TEXT,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      restore_status TEXT,
      version INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS pr_drafts_by_revision ON pr_review_drafts(pr, revision);

    CREATE TABLE IF NOT EXISTS pr_revision_aliases (
      pr TEXT NOT NULL,
      revision TEXT NOT NULL,
      stored TEXT NOT NULL,
      PRIMARY KEY (pr, revision)
    );

    CREATE TABLE IF NOT EXISTS pr_requests (
      request TEXT NOT NULL,
      item INTEGER NOT NULL,
      pr TEXT NOT NULL,
      head TEXT NOT NULL,
      branch TEXT NOT NULL,
      instructions TEXT NOT NULL,
      thread TEXT NOT NULL,
      context TEXT NOT NULL,
      summary TEXT,
      suggestion TEXT,
      created INTEGER NOT NULL DEFAULT (unixepoch()),
      PRIMARY KEY (request, item)
    );
    CREATE INDEX IF NOT EXISTS pr_answers ON pr_requests(pr, thread);

    CREATE TABLE IF NOT EXISTS viewed_files (
      ref TEXT NOT NULL,
      file_path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      viewed_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (ref, file_path)
    );
  `);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('pr_requests') WHERE name = 'created'").get()) {
    db.exec('ALTER TABLE pr_requests ADD COLUMN created INTEGER');
    db.exec('UPDATE pr_requests SET created = unixepoch()');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('pr_review_drafts') WHERE name = 'restore_status'").get()) {
    db.exec('ALTER TABLE pr_review_drafts ADD COLUMN restore_status TEXT');
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('pr_submissions') WHERE name = 'attempt'").get()) {
    db.transaction(() => {
      db.exec('ALTER TABLE pr_submissions ADD COLUMN attempt TEXT; ALTER TABLE pr_submissions ADD COLUMN drafts TEXT');
      db.exec("UPDATE pr_submissions SET attempt = digest, drafts = '[]' WHERE started IS NOT NULL");
    }).immediate();
  }
  db.exec("DELETE FROM pr_requests WHERE summary IS NULL AND created < unixepoch('now', '-1 day')");
}

export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
