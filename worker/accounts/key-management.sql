CREATE TABLE passkey_slot_sequence (
    player_id TEXT PRIMARY KEY NOT NULL REFERENCES passkey_users (player_id) ON DELETE CASCADE,
    next_slot INTEGER NOT NULL CHECK (next_slot > 0)
);

CREATE TABLE passkey_slots (
    credential_id TEXT PRIMARY KEY NOT NULL REFERENCES passkeys (credential_id) ON DELETE CASCADE,
    player_id TEXT NOT NULL REFERENCES passkey_users (player_id) ON DELETE CASCADE,
    slot INTEGER NOT NULL CHECK (slot > 0),
    UNIQUE (player_id, slot)
);

INSERT INTO passkey_slots (credential_id, player_id, slot)
SELECT credential_id, player_id, row_number() OVER (PARTITION BY player_id ORDER BY rowid)
FROM passkeys;

INSERT INTO passkey_slot_sequence (player_id, next_slot)
SELECT player_id, max(slot) + 1 FROM passkey_slots GROUP BY player_id;

CREATE TRIGGER assign_passkey_slot AFTER INSERT ON passkeys
BEGIN
    INSERT INTO passkey_slot_sequence (player_id, next_slot) VALUES (NEW.player_id, 1)
    ON CONFLICT (player_id) DO NOTHING;
    INSERT INTO passkey_slots (credential_id, player_id, slot)
    SELECT NEW.credential_id, NEW.player_id, next_slot FROM passkey_slot_sequence
    WHERE player_id = NEW.player_id;
    UPDATE passkey_slot_sequence SET next_slot = next_slot + 1 WHERE player_id = NEW.player_id;
END;

CREATE TABLE key_change_challenges (
    binding TEXT PRIMARY KEY NOT NULL REFERENCES sessions (session_id) ON DELETE CASCADE,
    player_id TEXT NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    generation INTEGER NOT NULL,
    purpose TEXT NOT NULL CHECK (purpose IN ('add', 'remove', 'registration')),
    target_slot INTEGER,
    challenge TEXT NOT NULL,
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0 CHECK (consumed IN (0, 1)),
    CHECK ((purpose = 'remove') = (target_slot IS NOT NULL))
);

CREATE VIEW key_management_sessions (
    action, player_id, nickname, nickname_version, generation, session_id, expires_at,
    token_hash, source_session_id, credential_id, public_key, counter, target_slot, challenge, issued_at
) AS SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER change_passkey_session INSTEAD OF INSERT ON key_management_sessions
BEGIN
    INSERT INTO passkeys (credential_id, player_id, public_key, counter)
    SELECT NEW.credential_id, NEW.player_id, NEW.public_key, NEW.counter WHERE NEW.action = 'add';

    INSERT INTO passkey_sessions
        (action, player_id, nickname, nickname_version, generation, session_id, expires_at,
         token_hash, source_session_id, credential_id, counter)
    VALUES ('login', NEW.player_id, NEW.nickname, NEW.nickname_version, NEW.generation,
            NEW.session_id, NEW.expires_at, NEW.token_hash, NEW.source_session_id,
            NEW.credential_id, NEW.counter);

    DELETE FROM passkeys WHERE NEW.action = 'remove' AND player_id = NEW.player_id
      AND credential_id = (SELECT credential_id FROM passkey_slots
                           WHERE player_id = NEW.player_id AND slot = NEW.target_slot)
      AND (SELECT count(*) FROM passkeys WHERE player_id = NEW.player_id) > 1;

    INSERT INTO key_change_challenges
        (binding, player_id, generation, purpose, challenge, issued_at, expires_at)
    SELECT NEW.session_id, NEW.player_id, NEW.generation, 'registration', NEW.challenge,
           NEW.issued_at, NEW.issued_at + 120000 WHERE NEW.action = 'reauth_add';
END;
