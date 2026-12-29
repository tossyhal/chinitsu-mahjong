ALTER TABLE deletion_challenges ADD COLUMN reservation_id TEXT;

-- 予約の削除後も申請を照合できるよう、予約IDには外部キーを設けない。
CREATE TABLE pending_deletions (
    player_id TEXT PRIMARY KEY NOT NULL REFERENCES players (player_id) ON DELETE CASCADE,
    reservation_id TEXT NOT NULL UNIQUE
);

CREATE TRIGGER revoke_pending_deletion AFTER INSERT ON pending_deletions
BEGIN
    DELETE FROM seat_logins WHERE player_id = NEW.player_id OR source_player_id = NEW.player_id;
    DELETE FROM passkey_challenges WHERE player_id = NEW.player_id;
    DELETE FROM passkey_users WHERE player_id = NEW.player_id;
    DELETE FROM sessions WHERE player_id = NEW.player_id;
END;

CREATE TRIGGER complete_pending_deletion AFTER DELETE ON seat_reservations
WHEN EXISTS (SELECT 1 FROM pending_deletions WHERE player_id = OLD.player_id)
BEGIN
    SELECT RAISE(ABORT, 'pending deletion requires matching finished notice')
    WHERE NOT EXISTS (
        SELECT 1 FROM pending_deletions d JOIN finished_notices n ON n.player_id = d.player_id
        WHERE d.player_id = OLD.player_id AND d.reservation_id = OLD.reservation_id
          AND n.reservation_id = OLD.reservation_id AND n.room_id = OLD.room_id AND n.seat = OLD.seat
    );
    DELETE FROM players WHERE player_id = OLD.player_id;
END;
