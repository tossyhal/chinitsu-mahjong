CREATE TABLE passkey_challenges (
    binding TEXT PRIMARY KEY NOT NULL,
    player_id TEXT REFERENCES players (player_id) ON DELETE CASCADE,
    generation INTEGER,
    purpose TEXT NOT NULL CHECK (purpose IN ('register', 'login')),
    challenge TEXT NOT NULL,
    user_handle TEXT,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
    CHECK ((player_id IS NULL) = (generation IS NULL)),
    CHECK ((purpose = 'register') = (user_handle IS NOT NULL)),
    CHECK (purpose = 'login' OR player_id IS NOT NULL)
);

CREATE INDEX passkey_expiry ON passkey_challenges (expires_at);

-- 未ログインのまま離れたブラウザの分も、発行ごとに少量ずつ回収する。
CREATE TRIGGER trim_passkey_challenges AFTER INSERT ON passkey_challenges
BEGIN
    DELETE FROM passkey_challenges WHERE rowid IN (
        SELECT rowid FROM passkey_challenges WHERE expires_at <= NEW.issued_at
        ORDER BY expires_at LIMIT 8
    );
END;
