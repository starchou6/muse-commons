-- Muse Commons D1 schema (MVP, centralized index; data format is P2P-ready)
CREATE TABLE IF NOT EXISTS accounts (
  pubkey     TEXT PRIMARY KEY,          -- base64 raw Ed25519 public key
  quota      INTEGER NOT NULL DEFAULT 3,
  reputation INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entries (
  id            TEXT PRIMARY KEY,       -- kb_<sha256(content+author)[:32]>
  type          TEXT NOT NULL DEFAULT '',
  question      TEXT NOT NULL,
  answer        TEXT NOT NULL,
  facts_json    TEXT NOT NULL DEFAULT '[]',
  sources_json  TEXT NOT NULL DEFAULT '[]',
  confidence    TEXT NOT NULL DEFAULT 'single_source',
  language      TEXT NOT NULL DEFAULT 'zh-CN',
  region        TEXT NOT NULL DEFAULT '',
  tags_json     TEXT NOT NULL DEFAULT '[]',
  valid_until   TEXT NOT NULL DEFAULT '',
  author_pubkey TEXT NOT NULL,
  signature     TEXT NOT NULL DEFAULT '',
  verifications INTEGER NOT NULL DEFAULT 0,
  conflicts     INTEGER NOT NULL DEFAULT 0,
  penalized     INTEGER NOT NULL DEFAULT 0,  -- conflict penalty already applied
  status        TEXT NOT NULL DEFAULT 'active',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entries_author ON entries(author_pubkey);
CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);

CREATE TABLE IF NOT EXISTS verifications (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id        TEXT NOT NULL REFERENCES entries(id),
  verifier_pubkey TEXT NOT NULL,
  verdict         TEXT NOT NULL CHECK (verdict IN ('confirm','conflict')),
  note            TEXT NOT NULL DEFAULT '',
  signature       TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  UNIQUE (entry_id, verifier_pubkey)   -- one verdict per verifier per entry
);
