CREATE TABLE sync_status (
  device TEXT PRIMARY KEY,
  expires_at INTEGER,
  reported_at_ms INTEGER NOT NULL
);
