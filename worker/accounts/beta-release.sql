-- 新規の公開β用D1のみ。最終文まで識別行を作らず、不完全な移行ではAPIも巡回も許可しない。
CREATE TABLE beta_release_preflight (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO beta_release_preflight (ok)
SELECT CASE WHEN
    EXISTS (SELECT 1 FROM usage_guard
        WHERE id = 1 AND checked_at = 0 AND status = 'unknown' AND stopped = 1)
    AND EXISTS (SELECT 1 FROM beta_capacity
        WHERE id = 1 AND day <= unixepoch() / 86400 AND guest_count = 0 AND room_count = 0
            AND guest_limit = 50 AND room_limit = 100)
    AND EXISTS (SELECT 1 FROM admission_capacity
        WHERE id = 1 AND day = 0 AND starts = 0 AND next_hand_day = 0 AND next_hands = 0
            AND json_extract(budget, '$.day') BETWEEN 0 AND unixepoch() / 86400
            AND budget = json_object(
                'day', json_extract(budget, '$.day'), 'matches', 10, 'tables', 2,
                'resources', json_array(
                    json_object('name', 'do_writes', 'remaining', 100000, 'reserved', 80000,
                                'perMatch', 1000, 'perResume', 100, 'perNextHand', 100),
                    json_object('name', 'd1_writes', 'remaining', 100000, 'reserved', 80000,
                                'perMatch', 1000, 'perResume', 100, 'perNextHand', 100)
                )))
    AND EXISTS (SELECT 1 FROM recovery_cursor WHERE id = 1 AND last_row = 0 AND upper_row = 0)
    AND NOT EXISTS (SELECT guest_last_day FROM players)
    AND NOT EXISTS (SELECT 1 FROM sessions)
    AND NOT EXISTS (SELECT 1 FROM player_stats)
    AND NOT EXISTS (SELECT 1 FROM mode_stats)
    AND NOT EXISTS (SELECT 1 FROM result_receipts)
    AND NOT EXISTS (SELECT 1 FROM seat_reservations)
    AND NOT EXISTS (SELECT 1 FROM admission_windows)
    AND NOT EXISTS (SELECT 1 FROM invalid_notices)
    AND NOT EXISTS (SELECT 1 FROM finished_notices)
    AND NOT EXISTS (SELECT 1 FROM passkey_users)
    AND NOT EXISTS (SELECT 1 FROM passkeys)
    AND NOT EXISTS (SELECT 1 FROM passkey_challenges)
    AND NOT EXISTS (SELECT 1 FROM passkey_slots)
    AND NOT EXISTS (SELECT 1 FROM passkey_slot_sequence)
    AND NOT EXISTS (SELECT 1 FROM key_change_challenges)
    AND NOT EXISTS (SELECT 1 FROM deletion_challenges)
    AND NOT EXISTS (SELECT 1 FROM pending_deletions)
    AND NOT EXISTS (SELECT 1 FROM seat_logins)
    AND NOT EXISTS (SELECT 1 FROM rematch_offers)
    -- 適用漏れや同名の空定義を検出する。移行ファイル自体の照合は配信前に行う。
    AND NOT EXISTS (
        WITH required(kind, object, target, fragment) AS (VALUES
            ('index', 'guest_expiry', 'players', 'guest_last_day'),
            ('trigger', 'start_guest_retention', 'players', 'guest_last_day'),
            ('trigger', 'stop_guest_retention', 'passkey_users', 'guest_last_day'),
            ('trigger', 'touch_guest_on_release', 'seat_reservations', 'guest_last_day'),
            ('trigger', 'trial_budget_not_null_insert', 'admission_capacity', 'RAISE'),
            ('trigger', 'trial_budget_not_null_update', 'admission_capacity', 'RAISE'),
            ('trigger', 'beta_capacity_no_delete', 'beta_capacity', 'RAISE'),
            ('trigger', 'beta_capacity_no_replace', 'beta_capacity', 'RAISE'),
            ('trigger', 'beta_capacity_monotonic', 'beta_capacity', 'RAISE'),
            ('trigger', 'beta_count_guest', 'new_guests', 'guest_count'),
            ('trigger', 'beta_count_room', 'seat_reservations', 'room_count'),
            ('trigger', 'usage_guard_guest', 'new_guests', 'usage_open'),
            ('trigger', 'usage_guard_room', 'seat_reservations', 'usage_open'),
            ('trigger', 'usage_guard_start', 'seat_reservations', 'usage_open'),
            ('trigger', 'usage_guard_rematch', 'rematch_requests', 'usage_open'),
            ('trigger', 'count_admitted_start', 'seat_reservations', 'starts'),
            ('trigger', 'count_next_hand', 'seat_reservations', 'next_hands'),
            ('trigger', 'create_guest', 'new_guests', 'players'),
            ('trigger', 'wait_rematch', 'rematch_requests', 'rematch_offers'),
            ('trigger', 'start_rematch', 'rematch_requests', 'seat_reservations'),
            ('view', 'usage_open', 'usage_open', 'checked_at'),
            ('view', 'new_guests', 'new_guests', 'nickname'),
            ('view', 'rematch_requests', 'rematch_requests', 'room_id')
        )
        SELECT 1 FROM required r WHERE NOT EXISTS (
            SELECT 1 FROM sqlite_schema s WHERE s.type = r.kind AND s.name = r.object
                AND s.tbl_name = r.target AND instr(s.sql, r.fragment) > 0
        )
    )
THEN 1 ELSE 0 END;
DROP TABLE beta_release_preflight;

CREATE TABLE beta_release (id INTEGER PRIMARY KEY CHECK (id = 1));
CREATE TRIGGER beta_release_no_delete BEFORE DELETE ON beta_release
BEGIN
    SELECT RAISE(ABORT, 'beta release identity cannot be deleted');
END;
CREATE TRIGGER beta_release_no_replace BEFORE INSERT ON beta_release
WHEN EXISTS (SELECT 1 FROM beta_release)
BEGIN
    SELECT RAISE(ABORT, 'beta release identity already exists');
END;
CREATE TRIGGER beta_guard_no_delete BEFORE DELETE ON usage_guard
BEGIN
    SELECT RAISE(ABORT, 'beta release guard cannot be deleted');
END;
CREATE TRIGGER beta_guard_no_replace BEFORE INSERT ON usage_guard
WHEN EXISTS (SELECT 1 FROM usage_guard)
BEGIN
    SELECT RAISE(ABORT, 'beta release guard already exists');
END;

-- 部屋作成・開始・再戦と違い、ゲスト発行は対戦予算を読まない。日替わり後の初回集計を待つ。
CREATE TRIGGER beta_guest_day INSTEAD OF INSERT ON new_guests
WHEN NOT EXISTS (
    SELECT 1 FROM usage_guard g, admission_capacity c
    WHERE g.id = 1 AND c.id = 1 AND g.checked_at / 86400 = unixepoch() / 86400
      AND CASE WHEN json_valid(c.budget) THEN json_extract(c.budget, '$.day') = unixepoch() / 86400 END
)
BEGIN
    SELECT RAISE(ABORT, 'guest capacity reached');
END;

-- 重い予算検査は停止からの手動再開時だけ行う。通常の巡回や進行卓では評価しない。
CREATE VIEW beta_resume_ready AS
SELECT g.id FROM usage_guard g
JOIN beta_capacity b ON b.id = 1
JOIN admission_capacity c ON c.id = 1
WHERE g.id = 1 AND g.status = 'ok' AND g.checked_at > 0
    AND g.checked_at <= unixepoch() AND unixepoch() - g.checked_at < 900
    AND g.checked_at / 86400 = unixepoch() / 86400
    AND b.day <= unixepoch() / 86400
    AND b.guest_limit BETWEEN 1 AND 50 AND b.room_limit BETWEEN 1 AND 100
    AND (b.day < unixepoch() / 86400 OR b.guest_count < b.guest_limit)
    AND (b.day < unixepoch() / 86400 OR b.room_count < b.room_limit)
    AND c.day <= unixepoch() / 86400 AND c.next_hand_day <= unixepoch() / 86400
    AND CASE WHEN json_valid(c.budget) THEN
        json_type(c.budget) = 'object'
        AND NOT EXISTS (
            SELECT 1 FROM json_tree(c.budget) WHERE key IS NOT NULL
            GROUP BY parent, key HAVING count(*) > 1
        )
        AND json_type(c.budget, '$.day') = 'integer'
        AND json_extract(c.budget, '$.day') = unixepoch() / 86400
        AND json_type(c.budget, '$.matches') = 'integer'
        AND json_extract(c.budget, '$.matches') BETWEEN 1 AND 10
        AND (c.day < unixepoch() / 86400 OR c.starts < json_extract(c.budget, '$.matches'))
        AND json_type(c.budget, '$.tables') = 'integer'
        AND json_extract(c.budget, '$.tables') BETWEEN 1 AND 2
        AND json_type(c.budget, '$.resources') = 'array'
        AND (SELECT count(DISTINCT json_extract(value, '$.name')) FROM json_each(c.budget, '$.resources')
             WHERE type = 'object' AND json_extract(value, '$.name') IN ('do_writes', 'd1_writes')) = 2
        AND NOT EXISTS (
            SELECT 1 FROM json_each(c.budget, '$.resources') r
            WHERE NOT CASE WHEN r.type = 'object' THEN COALESCE(
                json_type(r.value, '$.name') = 'text' AND json_extract(r.value, '$.name') <> ''
                AND json_type(r.value, '$.remaining') = 'integer'
                AND json_extract(r.value, '$.remaining') BETWEEN 0 AND 9007199254740991
                AND json_type(r.value, '$.reserved') = 'integer'
                AND json_extract(r.value, '$.reserved') BETWEEN 0 AND 9007199254740991
                AND json_type(r.value, '$.perMatch') = 'integer'
                AND json_extract(r.value, '$.perMatch') BETWEEN 1 AND 9007199254740991
                AND json_type(r.value, '$.perResume') = 'integer'
                AND json_extract(r.value, '$.perResume') BETWEEN 0 AND 9007199254740991
                AND json_type(r.value, '$.perNextHand') = 'integer'
                AND json_extract(r.value, '$.perNextHand') BETWEEN 0 AND 9007199254740991
                AND (json_extract(r.value, '$.name') NOT IN ('do_writes', 'd1_writes') OR (
                    json_extract(r.value, '$.remaining') <= 100000
                    AND json_extract(r.value, '$.reserved') >= 80000
                    AND json_extract(r.value, '$.perMatch') >= 1000
                    AND json_extract(r.value, '$.perResume') >= 100
                    AND json_extract(r.value, '$.perNextHand') >= 100
                ))
                AND json_extract(r.value, '$.perResume') <= json_extract(r.value, '$.reserved')
                AND ((CASE WHEN c.day = unixepoch() / 86400 THEN c.starts ELSE 0 END) + 1)
                    * json_extract(r.value, '$.perMatch')
                    + (CASE WHEN c.next_hand_day = unixepoch() / 86400 THEN c.next_hands ELSE 0 END)
                    * json_extract(r.value, '$.perNextHand')
                    <= json_extract(r.value, '$.remaining') - json_extract(r.value, '$.reserved')
            , 0) ELSE 0 END
        )
        AND NOT EXISTS (
            SELECT 1 FROM json_each(c.budget, '$.resources') r
            WHERE r.type = 'object'
            GROUP BY json_extract(r.value, '$.name') HAVING count(*) > 1
        )
    ELSE 0 END;

CREATE TRIGGER beta_guard_resume BEFORE UPDATE OF stopped ON usage_guard
WHEN OLD.stopped = 1 AND NEW.stopped = 0
    AND (NEW.checked_at IS NOT OLD.checked_at OR NEW.status IS NOT OLD.status
        OR NOT EXISTS (SELECT 1 FROM beta_resume_ready))
BEGIN
    SELECT RAISE(ABORT, 'beta release cannot resume');
END;

INSERT INTO beta_release (id) VALUES (1);
