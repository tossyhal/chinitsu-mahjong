export async function rollTrialBudget(db: D1Database, now: number): Promise<void> {
  if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("invalid time");
  const day = Math.floor(now / 86_400_000);
  // SQLite と JSON.parse の重複キー解釈は異なるため、重複があれば更新しない。
  await db
    .prepare(
      `UPDATE admission_capacity SET budget = json_set(budget, '$.day', CAST(? AS INTEGER))
       WHERE id = 1 AND day <= ? AND next_hand_day <= ? AND typeof(budget) = 'text'
         AND CASE WHEN json_valid(budget) THEN
           json_type(budget) = 'object'
           AND json_type(budget, '$.day') IN ('integer', 'real')
           AND json_extract(budget, '$.day') >= 0
           AND json_extract(budget, '$.day') = CAST(json_extract(budget, '$.day') AS INTEGER)
           AND json_extract(budget, '$.day') < ?
           AND NOT EXISTS (
             SELECT 1 FROM json_tree(budget) WHERE key IS NOT NULL
             GROUP BY parent, key HAVING count(*) > 1
           )
         ELSE 0 END`,
    )
    .bind(day, day, day, day)
    .run();
}
