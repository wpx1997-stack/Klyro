-- Migration 4: proxy authentication username and ordered jump-session chain.
-- Proxy passwords stay in the OS credential store; this table only stores ids.

ALTER TABLE sessions ADD COLUMN proxy_username TEXT;

CREATE TABLE session_jumps (
    session_id      TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    jump_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    sort_order      INTEGER NOT NULL,
    PRIMARY KEY (session_id, sort_order),
    UNIQUE (session_id, jump_session_id),
    CHECK (session_id <> jump_session_id)
);

CREATE INDEX idx_session_jumps_jump ON session_jumps(jump_session_id);
