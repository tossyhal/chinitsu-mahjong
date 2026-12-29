CREATE TABLE passkey_users (
    player_id TEXT PRIMARY KEY NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    user_handle TEXT NOT NULL UNIQUE CHECK (user_handle <> player_id)
);

CREATE TABLE passkeys (
    credential_id TEXT PRIMARY KEY NOT NULL,
    player_id TEXT NOT NULL REFERENCES passkey_users (player_id) ON DELETE CASCADE,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL CHECK (typeof(counter) = 'integer' AND counter BETWEEN 0 AND 4294967295)
);

CREATE INDEX passkeys_by_player ON passkeys (player_id);
CREATE INDEX sessions_by_player ON sessions (player_id);

-- 認証時の条件を満たした1行だけを受け取り、更新時点の表示名と版を返す。
CREATE VIEW passkey_sessions (
    action, player_id, nickname, nickname_version, generation,
    session_id, expires_at, token_hash, source_session_id,
    credential_id, user_handle, public_key, counter
) AS SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER issue_passkey_session INSTEAD OF INSERT ON passkey_sessions
BEGIN
    INSERT INTO passkey_users (player_id, user_handle)
    SELECT NEW.player_id, NEW.user_handle WHERE NEW.action = 'register';

    INSERT INTO passkeys (credential_id, player_id, public_key, counter)
    SELECT NEW.credential_id, NEW.player_id, NEW.public_key, NEW.counter WHERE NEW.action = 'register';

    UPDATE passkeys SET counter = NEW.counter
    WHERE NEW.action = 'login' AND credential_id = NEW.credential_id AND player_id = NEW.player_id;

    UPDATE players SET session_generation = NEW.generation WHERE player_id = NEW.player_id;
    DELETE FROM sessions WHERE player_id = NEW.player_id OR session_id = NEW.source_session_id;
    INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
    VALUES (NEW.session_id, NEW.player_id, NEW.generation, NEW.expires_at, NEW.token_hash);
END;
