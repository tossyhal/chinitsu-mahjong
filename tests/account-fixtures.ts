import { type DatabaseSync, type SQLInputValue } from "node:sqlite";
import { loadMigrations } from "../worker/accounts/migrations.ts";

export function migrate(
  db: DatabaseSync,
  through: 21 | 22 | 23 | 24 | 25 | 26 | 27 = 21,
  directory?: string,
) {
  for (const { sql } of loadMigrations(directory).slice(0, through)) {
    db.exec(sql.toString("utf8"));
  }
}

export function sqlite(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async run() {
              statement.run(...values);
            },
            async first<T>() {
              const row = statement.get(...values);
              return row ? ({ ...row } as T) : null;
            },
            async all() {
              return { results: statement.all(...values) };
            },
          };
        },
      };
    },
  };
}
