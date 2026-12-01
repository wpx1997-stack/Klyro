-- Migration 5: agent sessions, messages, runs, steps and events.
-- Agent API keys live in the OS credential store, never in these tables.

CREATE TABLE agent_sessions (
    id                  TEXT PRIMARY KEY,
    title               TEXT NOT NULL,
    chat_mode           TEXT NOT NULL DEFAULT 'auto'
                        CHECK (chat_mode IN ('auto', 'plan', 'flow')),
    terminal_session_id TEXT,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE agent_messages (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    seq        INTEGER NOT NULL,
    role       TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
    content    TEXT NOT NULL,
    payload    TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (session_id, seq)
);

CREATE TABLE agent_runs (
    id         TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    title      TEXT NOT NULL,
    intent     TEXT NOT NULL,
    host       TEXT NOT NULL,
    status     TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at   TEXT,
    summary    TEXT
);

CREATE TABLE agent_run_steps (
    id             TEXT PRIMARY KEY,
    run_id         TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    seq            INTEGER NOT NULL,
    title          TEXT NOT NULL,
    command        TEXT NOT NULL,
    risk           TEXT NOT NULL CHECK (risk IN ('read', 'write', 'high')),
    status         TEXT NOT NULL,
    started_at     TEXT,
    ended_at       TEXT,
    exit_code      INTEGER,
    output_excerpt TEXT,
    approval_at    TEXT,
    UNIQUE (run_id, seq)
);

CREATE TABLE agent_run_events (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id  TEXT NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    seq     INTEGER NOT NULL,
    at      TEXT NOT NULL,
    type    TEXT NOT NULL,
    payload TEXT NOT NULL,
    UNIQUE (run_id, seq)
);

CREATE INDEX idx_agent_sessions_updated_at ON agent_sessions(updated_at);
CREATE INDEX idx_agent_runs_session_started ON agent_runs(session_id, started_at);
