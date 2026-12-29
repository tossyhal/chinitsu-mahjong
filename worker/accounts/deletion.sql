CREATE TABLE deletion_challenges (
    binding TEXT PRIMARY KEY NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    player_id TEXT NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    challenge TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1))
);

-- 戦績に本人への外部キーはなく、ログイン準備の送信元は別人の席にも残り得る。
CREATE TRIGGER delete_player_data BEFORE DELETE ON players
BEGIN
    DELETE FROM seat_logins WHERE source_player_id = OLD.player_id;
    DELETE FROM player_stats WHERE player_id = OLD.player_id;
END;
