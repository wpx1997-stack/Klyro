-- Migration 1: initial schema for folders, sessions, forwards and settings.
-- Timestamps are UTC RFC3339 text. Booleans are stored as 0/1. No secret columns.

CREATE TABLE folders (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    parent_id  TEXT REFERENCES folders(id) ON DELETE CASCADE,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE sessions (
    id                TEXT PRIMARY KEY,
    name              TEXT NOT NULL,
    folder_id         TEXT REFERENCES folders(id) ON DELETE SET NULL,
    host              TEXT NOT NULL,
    port              INTEGER NOT NULL,
    user              TEXT NOT NULL,
    auth_type         TEXT NOT NULL CHECK (auth_type IN ('password', 'key')),
    key_path          TEXT,
    proxy_type        TEXT NOT NULL DEFAULT 'none' CHECK (proxy_type IN ('none', 'http', 'socks5')),
    proxy_host        TEXT,
    proxy_port        INTEGER,
    jump_host         TEXT,
    keepalive         INTEGER NOT NULL DEFAULT 30,
    timeout           INTEGER NOT NULL DEFAULT 10,
    auto_reconnect    INTEGER NOT NULL DEFAULT 1,
    default_path      TEXT,
    start_command     TEXT,
    log_enabled       INTEGER NOT NULL DEFAULT 1,
    tags              TEXT NOT NULL DEFAULT '[]',
    note              TEXT,
    color             TEXT NOT NULL DEFAULT 'blue',
    favorite          INTEGER NOT NULL DEFAULT 0,
    last_connected_at TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

CREATE TABLE forwards (
    id          TEXT PRIMARY KEY,
    session_id  TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    type        TEXT NOT NULL CHECK (type IN ('local', 'remote', 'socks5')),
    bind        TEXT NOT NULL DEFAULT '127.0.0.1',
    local_port  INTEGER NOT NULL,
    remote_host TEXT,
    remote_port INTEGER,
    enabled     INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE INDEX idx_sessions_folder_id ON sessions(folder_id);
CREATE INDEX idx_sessions_last_connected_at ON sessions(last_connected_at DESC);
CREATE INDEX idx_forwards_session_id ON forwards(session_id);
CREATE INDEX idx_folders_parent_id ON folders(parent_id);
