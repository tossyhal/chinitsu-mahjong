ALTER TABLE seat_reservations ADD COLUMN mode TEXT NOT NULL DEFAULT 'deathmatch'
    CHECK (mode IN ('deathmatch', 'east', 'half'));
