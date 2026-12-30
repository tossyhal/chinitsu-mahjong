import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { migrate } from "../../tests/account-fixtures.ts";
import { loadMigrations } from "./migrations.ts";

const expectedNames = [
  "results",
  "guests",
  "seats",
  "admission",
  "invalid",
  "finished",
  "room-mode",
  "statistics",
  "recovery",
  "invalid-reason",
  "nickname-version",
  "passkeys",
  "challenges",
  "seat-login",
  "key-management",
  "deletion",
  "pending-deletion",
  "retention",
  "capacity",
  "next-hand",
  "rematch",
  "trial-budget",
  "beta-capacity",
  "usage-guard",
  "guest-retention",
  "beta-release",
  "resume-receipts",
].map((name, index) => `${String(index + 1).padStart(4, "0")}_${name}.sql`);
const localNames = expectedNames.slice(0, 21);

function fixture(root: string) {
  const accounts = join(root, "worker/accounts");
  const output = join(root, "output");
  mkdirSync(accounts, { recursive: true });
  mkdirSync(output);
  for (const name of readdirSync("worker/accounts")) {
    if (name.endsWith(".sql") || name === "migrations.txt" || name === "migrations.ts") {
      cpSync(join("worker/accounts", name), join(accounts, name));
    }
  }
  return { accounts, output };
}

function stage(paths: ReturnType<typeof fixture>) {
  return spawnSync(process.execPath, [join(paths.accounts, "migrations.ts"), paths.output], {
    encoding: "utf8",
  });
}

function assertRejectedBeforeApplication(paths: ReturnType<typeof fixture>, label: string) {
  const result = stage(paths);
  assert.equal(result.status, 1, `${label}: ${result.stderr}`);
  assert.deepEqual(readdirSync(paths.output), [], label);
  using db = new DatabaseSync(":memory:");
  assert.throws(() => migrate(db, 26, paths.accounts), label);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema").all(), [], label);
}

test("local staging preserves the ordered migration names and exact SQL bytes", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "migration-stage-"));
  const paths = fixture(dir.path);
  const migrations = loadMigrations(paths.accounts);
  assert.deepEqual(
    migrations.map(({ name }) => name),
    expectedNames,
  );
  for (const { name, sql } of migrations) {
    assert.deepEqual(sql, readFileSync(join("worker/accounts", name.slice(5))), name);
  }
  const result = stage(paths);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(paths.output).sort(), localNames);
  for (const name of localNames) {
    assert.deepEqual(
      readFileSync(join(paths.output, name)),
      readFileSync(join("worker/accounts", name.slice(5))),
      name,
    );
  }
});

test("invalid manifests fail before any migration is applied", () => {
  const cases: [string, (lines: string[]) => void][] = [
    ["missing number", (lines) => lines.splice(10, 1)],
    ["duplicate number", (lines) => (lines[4] = lines[3])],
    ["duplicate source", (lines) => (lines[4] = "0005_admission.sql")],
    ["reordered", (lines) => ([lines[0], lines[1]] = [lines[1], lines[0]])],
    ["parent path", (lines) => (lines[1] = "0002_../guests.sql")],
    ["absolute path", (lines) => (lines[1] = "0002_/tmp/guests.sql")],
    ["external URL", (lines) => (lines[1] = "0002_https://example.invalid/guests.sql")],
    ["shell characters", (lines) => (lines[1] = "0002_guests;false.sql")],
    ["blank line", (lines) => (lines[1] = "")],
    ["NUL byte", (lines) => (lines[1] = "0002_gue\u0000sts.sql")],
    [
      "stage mixed into local",
      (lines) => {
        lines[20] = "0021_trial-budget.sql";
        lines[21] = "0022_rematch.sql";
      },
    ],
    [
      "later stages swapped",
      (lines) => {
        lines[22] = "0023_usage-guard.sql";
        lines[23] = "0024_beta-capacity.sql";
      },
    ],
    ["extra entry", (lines) => lines.push("0028_beta-release.sql")],
    ["invalid UTF-8", () => {}],
    ["missing final newline", () => {}],
  ];
  for (const [name, mutate] of cases) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "migration-invalid-"));
    const paths = fixture(dir.path);
    const manifest = join(paths.accounts, "migrations.txt");
    const lines = readFileSync(manifest, "utf8").trimEnd().split("\n");
    mutate(lines);
    const bytes = Buffer.from(lines.join("\n") + (name === "missing final newline" ? "" : "\n"));
    if (name === "invalid UTF-8") bytes[0] = 0xff;
    writeFileSync(manifest, bytes);
    assertRejectedBeforeApplication(paths, name);
  }
});

test("missing, unlisted and symlinked files fail before any migration is applied", () => {
  for (const problem of ["missing", "unlisted", "symlink", "manifest symlink"]) {
    using dir = mkdtempDisposableSync(join(tmpdir(), "migration-files-"));
    const paths = fixture(dir.path);
    const source = join(paths.accounts, "guests.sql");
    if (problem === "missing" || problem === "symlink") rmSync(source);
    if (problem === "symlink") symlinkSync("results.sql", source);
    if (problem === "unlisted") writeFileSync(join(paths.accounts, "extra.sql"), "SELECT 1;\n");
    if (problem === "manifest symlink") {
      const manifest = join(paths.accounts, "migrations.txt");
      cpSync(manifest, join(paths.accounts, "other.txt"));
      rmSync(manifest);
      symlinkSync("other.txt", manifest);
    }
    assertRejectedBeforeApplication(paths, problem);
  }
});

test("a missing final migration is rejected before applying any SQL", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "migration-missing-final-"));
  const paths = fixture(dir.path);
  const manifest = join(paths.accounts, "migrations.txt");
  const lines = readFileSync(manifest, "utf8").trimEnd().split("\n");
  lines.pop();
  writeFileSync(manifest, `${lines.join("\n")}\n`);
  assertRejectedBeforeApplication(paths, "missing final migration");
  using db = new DatabaseSync(":memory:");
  assert.throws(() => migrate(db, 21, paths.accounts));
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema").all(), []);
});

test("test fixtures apply the six later migrations at distinct ordered stages", () => {
  const stages: (21 | 22 | 23 | 24 | 25 | 26 | 27)[] = [21, 22, 23, 24, 25, 26, 27];
  for (const through of stages) {
    using db = new DatabaseSync(":memory:");
    migrate(db, through);
    const exists = (name: string) =>
      !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ?").get(name);
    const columns = db
      .prepare("PRAGMA table_info(players)")
      .all()
      .map((column) => column.name);
    assert.equal(exists("trial_budget_not_null_insert"), through >= 22);
    assert.equal(exists("beta_capacity"), through >= 23);
    assert.equal(exists("usage_guard"), through >= 24);
    assert.equal(columns.includes("guest_last_day"), through >= 25);
    assert.equal(exists("beta_release"), through >= 26);
    assert.equal(exists("resume_receipts"), through >= 27);
    assert.equal(exists("beta_receipt_release"), through >= 27);
  }
});

test("receipt migration preserves beta data and both release identities", () => {
  using db = new DatabaseSync(":memory:");
  migrate(db, 26);
  db.exec(`INSERT INTO players (player_id, nickname, session_generation) VALUES ('old', 'p', 2);
    INSERT INTO sessions (session_id, player_id, generation, expires_at, token_hash)
      VALUES ('old-session', 'old', 2, 10000, X'01');
    INSERT INTO player_stats (player_id, wins) VALUES ('old', 3);
    INSERT INTO result_receipts (match_id, fingerprint) VALUES ('old-match', X'02');`);
  const tables = [
    "players",
    "sessions",
    "player_stats",
    "result_receipts",
    "usage_guard",
    "beta_release",
  ];
  const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  db.exec(readFileSync("worker/accounts/resume-receipts.sql", "utf8"));
  assert.deepEqual(
    tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all()),
    before,
  );
  assert.equal(db.prepare("SELECT id FROM beta_release").get()?.id, 1);
  assert.equal(db.prepare("SELECT id FROM beta_receipt_release").get()?.id, 1);
  for (const sql of [
    "DELETE FROM beta_release",
    "INSERT OR REPLACE INTO beta_release VALUES (1)",
    "DELETE FROM beta_receipt_release",
    "INSERT OR REPLACE INTO beta_receipt_release VALUES (1)",
    "DELETE FROM usage_guard",
  ])
    assert.throws(() => db.exec(sql), /beta/i, sql);
});

test("receipt migration requires an existing stopped beta with no reserved seats", () => {
  const migration = readFileSync("worker/accounts/resume-receipts.sql", "utf8");
  for (const scenario of ["trial", "open", "seat", "damaged guard"] as const) {
    using db = new DatabaseSync(":memory:");
    migrate(db, scenario === "trial" ? 24 : 26);
    if (scenario === "open") {
      db.exec("UPDATE usage_guard SET status = 'ok', checked_at = unixepoch()");
      db.exec("UPDATE usage_guard SET stopped = 0");
    }
    if (scenario === "seat") {
      db.exec(`INSERT INTO players (player_id, nickname, session_generation) VALUES ('old', 'p', 1);
        INSERT INTO seat_reservations (player_id, reservation_id, room_id, seat, expires_at)
          VALUES ('old', 'old-seat', 'old-room', 'B', 1)`);
    }
    if (scenario === "damaged guard") db.exec("DROP TRIGGER beta_guard_resume");
    assert.throws(() => db.exec(migration), scenario);
    assert.equal(
      db
        .prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'beta_receipt_release'")
        .get()?.n,
      0,
      scenario,
    );
    if (scenario !== "trial")
      assert.equal(db.prepare("SELECT id FROM beta_release").get()?.id, 1, scenario);
    if (scenario === "seat")
      assert.equal(
        db.prepare("SELECT reservation_id FROM seat_reservations").get()?.reservation_id,
        "old-seat",
      );
  }
});
