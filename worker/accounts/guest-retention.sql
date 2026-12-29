-- 公開β専用。既存の利用日は推測せず、移行後の利用を確認するまで NULL とする。
ALTER TABLE players ADD COLUMN guest_last_day INTEGER
    CHECK (guest_last_day IS NULL OR (typeof(guest_last_day) = 'integer' AND guest_last_day >= 0));
CREATE INDEX guest_expiry ON players (guest_last_day) WHERE guest_last_day IS NOT NULL;

CREATE TRIGGER start_guest_retention AFTER INSERT ON players
BEGIN
    UPDATE players SET guest_last_day = CAST(unixepoch() / 86400 AS INTEGER)
    WHERE player_id = NEW.player_id;
END;

CREATE TRIGGER stop_guest_retention AFTER INSERT ON passkey_users
BEGIN
    UPDATE players SET guest_last_day = NULL WHERE player_id = NEW.player_id;
END;

-- 対局中の通信ごとには記録せず、戦績反映や障害復旧で遅れた解放も安全側に含める。
CREATE TRIGGER touch_guest_on_release AFTER DELETE ON seat_reservations
BEGIN
    UPDATE players SET guest_last_day = CAST(unixepoch() / 86400 AS INTEGER)
    WHERE player_id = OLD.player_id
      AND (guest_last_day IS NULL OR guest_last_day < CAST(unixepoch() / 86400 AS INTEGER))
      AND NOT EXISTS (SELECT 1 FROM passkey_users WHERE player_id = OLD.player_id)
      AND NOT EXISTS (SELECT 1 FROM pending_deletions WHERE player_id = OLD.player_id);
END;
