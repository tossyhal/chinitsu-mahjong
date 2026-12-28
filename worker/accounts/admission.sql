CREATE TABLE admission_windows (
    player_id TEXT NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('create', 'invite', 'connect')),
    minute INTEGER NOT NULL,
    attempts INTEGER NOT NULL CHECK (attempts > 0),
    PRIMARY KEY (player_id, kind)
);
