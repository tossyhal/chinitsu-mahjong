ALTER TABLE invalid_notices ADD COLUMN reason TEXT NOT NULL DEFAULT 'bothMissing'
    CHECK (reason IN ('bothMissing', 'serviceFailure'));
