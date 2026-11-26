CREATE TABLE snippets (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    command      TEXT NOT NULL,
    category     TEXT NOT NULL DEFAULT '其他',
    description  TEXT NOT NULL DEFAULT '',
    last_used_at TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE INDEX idx_snippets_last_used_at ON snippets(last_used_at DESC);
