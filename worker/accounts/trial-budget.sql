-- 試遊専用DBに既存の移行を適用した後で、一度だけ追加する。
-- 数値は少人数の試遊用の推計であり、実際の使用量や完走を保証しない。
CREATE TRIGGER IF NOT EXISTS trial_budget_not_null_insert
BEFORE INSERT ON admission_capacity WHEN NEW.budget IS NULL
BEGIN
    SELECT RAISE(ABORT, 'trial budget cannot be null');
END;

CREATE TRIGGER IF NOT EXISTS trial_budget_not_null_update
BEFORE UPDATE OF budget ON admission_capacity WHEN NEW.budget IS NULL
BEGIN
    SELECT RAISE(ABORT, 'trial budget cannot be null');
END;

UPDATE admission_capacity
SET budget = json_object(
    'day', unixepoch() / 86400,
    'matches', 10,
    'tables', 2,
    'resources', json_array(
        json_object('name', 'do_writes', 'remaining', 100000, 'reserved', 80000,
                    'perMatch', 1000, 'perResume', 100, 'perNextHand', 100),
        json_object('name', 'd1_writes', 'remaining', 100000, 'reserved', 80000,
                    'perMatch', 1000, 'perResume', 100, 'perNextHand', 100)
    )
)
WHERE id = 1 AND budget IS NULL;
