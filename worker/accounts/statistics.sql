CREATE TABLE mode_stats (
    player_id TEXT NOT NULL REFERENCES player_stats (player_id) ON DELETE CASCADE,
    mode TEXT NOT NULL CHECK (mode IN ('deathmatch', 'east', 'half')),
    wins INTEGER NOT NULL,
    losses INTEGER NOT NULL,
    draws INTEGER NOT NULL,
    streak INTEGER NOT NULL,
    best_streak INTEGER NOT NULL,
    net_points INTEGER NOT NULL,
    busts INTEGER NOT NULL,
    knockouts INTEGER NOT NULL,
    PRIMARY KEY (player_id, mode)
) WITHOUT ROWID;

-- 以前の戦績は勝敗と連勝のみ。形式・点数を推定して埋めない。
CREATE VIEW match_results_scored (match_id, fingerprint, player_a, player_b, winner, mode, net_a, bankrupt) AS
SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL WHERE 0;

CREATE TRIGGER apply_scored_result INSTEAD OF INSERT ON match_results_scored
BEGIN
    INSERT INTO match_results (match_id, fingerprint, player_a, player_b, winner)
    VALUES (NEW.match_id, NEW.fingerprint, NEW.player_a, NEW.player_b, NEW.winner);

    INSERT INTO mode_stats (player_id, mode, wins, losses, draws, streak, best_streak, net_points, busts, knockouts)
    SELECT player_id, NEW.mode, player_id IS NEW.winner,
        NEW.winner IS NOT NULL AND player_id <> NEW.winner, NEW.winner IS NULL,
        player_id IS NEW.winner, player_id IS NEW.winner,
        CASE WHEN player_id = NEW.player_a THEN NEW.net_a ELSE -NEW.net_a END,
        player_id IS NEW.bankrupt, NEW.bankrupt IS NOT NULL AND player_id <> NEW.bankrupt
    FROM player_stats WHERE player_id IN (NEW.player_a, NEW.player_b)
    ON CONFLICT (player_id, mode) DO UPDATE SET
        wins = mode_stats.wins + excluded.wins,
        losses = mode_stats.losses + excluded.losses,
        draws = mode_stats.draws + excluded.draws,
        streak = CASE WHEN excluded.wins THEN mode_stats.streak + 1 ELSE 0 END,
        best_streak = CASE WHEN excluded.wins THEN max(mode_stats.best_streak, mode_stats.streak + 1) ELSE mode_stats.best_streak END,
        net_points = mode_stats.net_points + excluded.net_points,
        busts = mode_stats.busts + excluded.busts,
        knockouts = mode_stats.knockouts + excluded.knockouts;

    SELECT RAISE(ABORT, 'expected two mode records') WHERE changes() <> 2;
END;
