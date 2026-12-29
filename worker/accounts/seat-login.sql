CREATE TABLE seat_logins (
    reservation_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_reservations (reservation_id) ON DELETE CASCADE,
    player_id TEXT NOT NULL,
    room_id TEXT NOT NULL,
    seat TEXT NOT NULL CHECK (seat IN ('A', 'B')),
    generation INTEGER NOT NULL,
    session_id TEXT NOT NULL UNIQUE,
    session_expires_at INTEGER NOT NULL,
    token_hash BLOB NOT NULL,
    source_session_id TEXT,
    source_player_id TEXT,
    source_generation INTEGER,
    credential_id TEXT NOT NULL,
    user_handle TEXT NOT NULL,
    public_key BLOB NOT NULL,
    counter INTEGER NOT NULL CHECK (typeof(counter) = 'integer' AND counter BETWEEN 0 AND 4294967295),
    new_counter INTEGER NOT NULL CHECK (typeof(new_counter) = 'integer' AND new_counter BETWEEN 0 AND 4294967295),
    expires_at INTEGER NOT NULL,
    CHECK ((source_session_id IS NULL AND source_player_id IS NULL AND source_generation IS NULL)
        OR (source_session_id IS NOT NULL AND source_player_id IS NOT NULL AND source_generation IS NOT NULL)),
    CHECK ((counter = 0 AND new_counter = 0) OR new_counter > counter)
);

-- 既存の発行処理と準備行の消費を同じSQL文で確定する。
CREATE TRIGGER consume_seat_login AFTER INSERT ON sessions
BEGIN
    DELETE FROM seat_logins WHERE session_id = NEW.session_id;
END;
