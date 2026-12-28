CREATE TABLE seat_reservations (
    player_id TEXT PRIMARY KEY NOT NULL REFERENCES players (player_id),
    reservation_id TEXT NOT NULL UNIQUE,
    room_id TEXT NOT NULL,
    seat TEXT NOT NULL CHECK (seat IN ('A', 'B')),
    expires_at INTEGER NOT NULL,
    confirmed INTEGER NOT NULL DEFAULT 0 CHECK (confirmed IN (0, 1)),
    token_hash BLOB UNIQUE,
    code TEXT UNIQUE,
    UNIQUE (room_id, seat),
    -- 招待は部屋主の席と同時に作成・削除する。相手の席は別の予約として残す。
    CHECK ((seat = 'A' AND token_hash IS NOT NULL AND code IS NOT NULL)
        OR (seat = 'B' AND token_hash IS NULL AND code IS NULL))
);
