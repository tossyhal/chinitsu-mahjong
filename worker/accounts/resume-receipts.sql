CREATE TABLE resume_receipts_preflight (ok INTEGER NOT NULL CHECK (ok = 1));
INSERT INTO resume_receipts_preflight (ok)
SELECT CASE WHEN
    EXISTS (SELECT 1 FROM beta_release WHERE id = 1)
    AND EXISTS (SELECT 1 FROM usage_guard WHERE id = 1 AND stopped = 1)
    AND NOT EXISTS (SELECT 1 FROM seat_reservations)
    AND NOT EXISTS (
        WITH required(name, target) AS (VALUES
            ('beta_release_no_delete', 'beta_release'),
            ('beta_release_no_replace', 'beta_release'),
            ('beta_guard_no_delete', 'usage_guard'),
            ('beta_guard_no_replace', 'usage_guard'),
            ('beta_guard_resume', 'usage_guard')
        )
        SELECT 1 FROM required r WHERE NOT EXISTS (
            SELECT 1 FROM sqlite_schema s WHERE s.type = 'trigger' AND s.name = r.name
                AND s.tbl_name = r.target AND instr(s.sql, 'RAISE') > 0
        )
    )
THEN 1 ELSE 0 END;
DROP TABLE resume_receipts_preflight;

CREATE TABLE resume_receipts (
    reservation_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_reservations (reservation_id) ON DELETE CASCADE,
    match_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 0 AND 9007199254740991),
    disconnected_at INTEGER CHECK (disconnected_at IS NULL OR (typeof(disconnected_at) = 'integer' AND disconnected_at BETWEEN 0 AND 9007199254740991)),
    received_at INTEGER CHECK (received_at IS NULL OR (typeof(received_at) = 'integer' AND received_at BETWEEN 0 AND 9007199254740991)),
    CHECK (received_at IS NOT NULL OR disconnected_at IS NOT NULL),
    CHECK (received_at IS NULL OR disconnected_at IS NULL OR received_at >= disconnected_at)
) WITHOUT ROWID;

CREATE TABLE beta_receipt_release (id INTEGER PRIMARY KEY CHECK (id = 1));
CREATE TRIGGER beta_receipt_release_no_delete BEFORE DELETE ON beta_receipt_release
BEGIN
    SELECT RAISE(ABORT, 'beta receipt release identity cannot be deleted');
END;
CREATE TRIGGER beta_receipt_release_no_replace BEFORE INSERT ON beta_receipt_release
WHEN EXISTS (SELECT 1 FROM beta_receipt_release)
BEGIN
    SELECT RAISE(ABORT, 'beta receipt release identity already exists');
END;
INSERT INTO beta_receipt_release (id) VALUES (1);
