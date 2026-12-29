CREATE TABLE players (
    player_id TEXT PRIMARY KEY NOT NULL,
    nickname TEXT NOT NULL,
    session_generation INTEGER NOT NULL
);

CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY NOT NULL,
    player_id TEXT NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    token_hash BLOB NOT NULL UNIQUE
);

-- 初回の本人・セッション・戦績を1文で確定する書き込み専用の窓口。
CREATE VIEW new_guests (player_id, nickname, session_id, generation, expires_at, token_hash) AS
SELECT NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER create_guest INSTEAD OF INSERT ON new_guests
BEGIN
    INSERT INTO players (player_id, nickname, session_generation)
    VALUES (NEW.player_id, NEW.nickname, NEW.generation);

    INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
    VALUES (NEW.session_id, NEW.player_id, NEW.generation, NEW.expires_at, NEW.token_hash);

    INSERT INTO player_stats (player_id) VALUES (NEW.player_id);
END;
