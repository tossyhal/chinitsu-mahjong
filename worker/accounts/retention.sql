CREATE INDEX finished_expiry ON finished_notices (ended_at);
CREATE INDEX invalid_expiry ON invalid_notices (ended_at);
CREATE INDEX key_change_expiry ON key_change_challenges (expires_at);
CREATE INDEX deletion_expiry ON deletion_challenges (expires_at);
CREATE INDEX seat_login_expiry ON seat_logins (expires_at);
