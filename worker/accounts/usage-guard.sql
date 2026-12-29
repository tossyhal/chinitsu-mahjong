-- 試遊専用DBの移行0023の後に適用し、監視値の確認と明示的な再開までは停止する。
CREATE TABLE IF NOT EXISTS usage_guard (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    checked_at INTEGER NOT NULL DEFAULT 0 CHECK (typeof(checked_at) = 'integer' AND checked_at >= 0),
    status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('ok', 'limit', 'unknown')),
    stopped INTEGER NOT NULL DEFAULT 1 CHECK (typeof(stopped) = 'integer' AND stopped IN (0, 1))
);

INSERT INTO usage_guard (id)
SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM usage_guard);

CREATE VIEW IF NOT EXISTS usage_open AS
SELECT id FROM usage_guard
WHERE id = 1 AND stopped = 0 AND status = 'ok' AND checked_at > 0
    AND checked_at <= unixepoch() AND unixepoch() - checked_at < 900;

CREATE TRIGGER IF NOT EXISTS usage_guard_guest
INSTEAD OF INSERT ON new_guests WHEN NOT EXISTS (SELECT 1 FROM usage_open)
BEGIN
    SELECT RAISE(ABORT, 'guest capacity reached');
END;

-- 着席済みの再送は従来どおり ON CONFLICT で処理し、実際の新設だけを取り消す。
CREATE TRIGGER IF NOT EXISTS usage_guard_room
AFTER INSERT ON seat_reservations
WHEN NEW.seat = 'A' AND NEW.rematch_of IS NULL AND NOT EXISTS (SELECT 1 FROM usage_open)
BEGIN
    SELECT RAISE(ABORT, 'room capacity reached');
END;

-- 再戦は別のINSTEAD OFトリガーで原子的に拒否する。
CREATE TRIGGER IF NOT EXISTS usage_guard_start
BEFORE UPDATE OF start_day, start_host ON seat_reservations
WHEN NEW.rematch_of IS NULL AND NEW.start_day IS NOT NULL
    AND (OLD.start_day IS NOT NEW.start_day OR OLD.start_host IS NOT NEW.start_host)
    AND NOT EXISTS (SELECT 1 FROM usage_open)
BEGIN
    SELECT RAISE(IGNORE);
END;

CREATE TRIGGER IF NOT EXISTS usage_guard_rematch
INSTEAD OF INSERT ON rematch_requests
WHEN NOT EXISTS (SELECT 1 FROM usage_open)
BEGIN
    SELECT RAISE(ABORT, 'rematch capacity reached');
END;
