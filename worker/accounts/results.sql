CREATE TABLE player_stats (
    player_id TEXT PRIMARY KEY NOT NULL,
    wins INTEGER NOT NULL DEFAULT 0,
    losses INTEGER NOT NULL DEFAULT 0,
    draws INTEGER NOT NULL DEFAULT 0,
    streak INTEGER NOT NULL DEFAULT 0,
    best_streak INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE result_receipts (
    match_id TEXT PRIMARY KEY NOT NULL,
    fingerprint BLOB NOT NULL
);

-- 照合記録には両者のIDと勝敗を残さず、更新時だけビュー経由で渡す。
CREATE VIEW match_results AS
SELECT match_id, fingerprint, NULL AS player_a, NULL AS player_b, NULL AS winner
FROM result_receipts;

CREATE TRIGGER apply_result INSTEAD OF INSERT ON match_results
BEGIN
    INSERT INTO result_receipts (match_id, fingerprint) VALUES (NEW.match_id, NEW.fingerprint);

    UPDATE player_stats
    SET wins = wins + (player_id IS NEW.winner),
        losses = losses + (NEW.winner IS NOT NULL AND player_id <> NEW.winner),
        draws = draws + (NEW.winner IS NULL),
        streak = CASE WHEN player_id = NEW.winner THEN streak + 1 ELSE 0 END,
        best_streak = CASE WHEN player_id = NEW.winner THEN max(best_streak, streak + 1) ELSE best_streak END
    WHERE player_id IN (NEW.player_a, NEW.player_b);

    SELECT RAISE(ABORT, 'expected two players') WHERE changes() <> 2;
END;
