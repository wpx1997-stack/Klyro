-- Session logging shipped after sessions already existed. Default it off so
-- an upgrade never starts recording terminal output without explicit consent.
UPDATE sessions SET log_enabled = 0;
