-- 変更時刻を版としても使い、古い画面からの上書きと短時間の連続変更を防ぐ。
ALTER TABLE players ADD COLUMN nickname_version INTEGER NOT NULL DEFAULT 0;
