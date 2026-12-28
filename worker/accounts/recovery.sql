CREATE TABLE recovery_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_row INTEGER NOT NULL,
    upper_row INTEGER NOT NULL
);

INSERT INTO recovery_cursor VALUES (1, 0, 0);
