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
    fence_epoch INTEGER NOT NULL DEFAULT 0 CHECK (fence_epoch IN (0, 1)),
    window_version INTEGER NOT NULL DEFAULT 0 CHECK (typeof(window_version) = 'integer' AND window_version BETWEEN 0 AND 9007199254740991),
    decisive_generation INTEGER CHECK (decisive_generation IS NULL OR (typeof(decisive_generation) = 'integer' AND decisive_generation BETWEEN 0 AND 9007199254740991)),
    decisive_disconnected_at INTEGER CHECK (decisive_disconnected_at IS NULL OR (typeof(decisive_disconnected_at) = 'integer' AND decisive_disconnected_at BETWEEN 0 AND 9007199254740991)),
    decisive_received_at INTEGER CHECK (decisive_received_at IS NULL OR (typeof(decisive_received_at) = 'integer' AND decisive_received_at BETWEEN 0 AND 9007199254740991)),
    decisive_peer_reservation_id TEXT,
    decisive_peer_generation INTEGER CHECK (decisive_peer_generation IS NULL OR (typeof(decisive_peer_generation) = 'integer' AND decisive_peer_generation BETWEEN 0 AND 9007199254740991)),
    decisive_peer_disconnected_at INTEGER CHECK (decisive_peer_disconnected_at IS NULL OR (typeof(decisive_peer_disconnected_at) = 'integer' AND decisive_peer_disconnected_at BETWEEN 0 AND 9007199254740991)),
    decisive_epoch INTEGER CHECK (decisive_epoch IS NULL OR decisive_epoch IN (0, 1)),
    both_generation INTEGER CHECK (both_generation IS NULL OR (typeof(both_generation) = 'integer' AND both_generation BETWEEN 0 AND 9007199254740991)),
    both_disconnected_at INTEGER CHECK (both_disconnected_at IS NULL OR (typeof(both_disconnected_at) = 'integer' AND both_disconnected_at BETWEEN 0 AND 9007199254740991)),
    both_peer_reservation_id TEXT,
    both_peer_generation INTEGER CHECK (both_peer_generation IS NULL OR (typeof(both_peer_generation) = 'integer' AND both_peer_generation BETWEEN 0 AND 9007199254740991)),
    both_peer_disconnected_at INTEGER CHECK (both_peer_disconnected_at IS NULL OR (typeof(both_peer_disconnected_at) = 'integer' AND both_peer_disconnected_at BETWEEN 0 AND 9007199254740991)),
    CHECK (received_at IS NOT NULL OR disconnected_at IS NOT NULL OR window_version > 0),
    CHECK (received_at IS NULL OR disconnected_at IS NULL OR received_at >= disconnected_at),
    CHECK (
        (decisive_received_at IS NULL AND decisive_generation IS NULL AND decisive_disconnected_at IS NULL
            AND decisive_peer_reservation_id IS NULL AND decisive_peer_generation IS NULL AND decisive_peer_disconnected_at IS NULL AND decisive_epoch IS NULL)
        OR (decisive_received_at IS NOT NULL AND decisive_generation IS NOT NULL AND decisive_disconnected_at IS NOT NULL
            AND decisive_peer_reservation_id IS NOT NULL AND decisive_peer_generation IS NOT NULL AND decisive_peer_disconnected_at IS NOT NULL AND decisive_epoch IS NOT NULL
            AND decisive_peer_reservation_id <> reservation_id AND decisive_generation <= generation
            AND decisive_received_at >= decisive_disconnected_at AND decisive_received_at >= decisive_peer_disconnected_at)
    ),
    CHECK (
        (both_generation IS NULL AND both_disconnected_at IS NULL AND both_peer_reservation_id IS NULL
            AND both_peer_generation IS NULL AND both_peer_disconnected_at IS NULL)
        OR (both_generation IS NOT NULL AND both_disconnected_at IS NOT NULL AND both_peer_reservation_id IS NOT NULL
            AND both_peer_generation IS NOT NULL AND both_peer_disconnected_at IS NOT NULL
            AND both_peer_reservation_id <> reservation_id AND both_generation <= generation
            AND both_peer_disconnected_at > both_disconnected_at
            AND both_peer_disconnected_at - both_disconnected_at < 60000)
    )
) WITHOUT ROWID;

CREATE TABLE absence_observations (
    reservation_id TEXT PRIMARY KEY NOT NULL REFERENCES seat_reservations (reservation_id) ON DELETE CASCADE,
    match_id TEXT CHECK (match_id IS NULL OR (typeof(match_id) = 'text' AND length(match_id) > 0)),
    generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 0 AND 9007199254740991),
    observed_at INTEGER NOT NULL CHECK (typeof(observed_at) = 'integer' AND observed_at BETWEEN 0 AND 9007199254740991)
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
