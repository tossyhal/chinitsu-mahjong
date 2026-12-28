-- 席を解放しても、切断中だった本人には直近の無効理由を返せるようにする。
CREATE TABLE invalid_notices (
    player_id TEXT PRIMARY KEY NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    room_id TEXT NOT NULL,
    ended_at INTEGER NOT NULL
);

CREATE TRIGGER release_invalid AFTER INSERT ON invalid_notices
BEGIN
    DELETE FROM seat_reservations WHERE player_id = NEW.player_id AND room_id = NEW.room_id;
END;
