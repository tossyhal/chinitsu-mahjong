import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { recordResult } from "./results.ts";

const schema = readFileSync(new URL("./results.sql", import.meta.url), "utf8");
const win = {
  kind: "valid",
  matchId: "one",
  players: { A: "alice", B: "bob" },
  winner: "A",
} as const;

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(schema);
  db.exec("INSERT INTO player_stats (player_id) VALUES ('alice'), ('bob')");
  return db;
}

function sqlite(db: DatabaseSync, loseResponse = false) {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async all() {
              const results = statement.all(...values);
              if (loseResponse) throw new Error("response lost");
              return { results };
            },
          };
        },
      };
    },
  };
}

function stats(db: DatabaseSync) {
  return db
    .prepare("SELECT * FROM player_stats ORDER BY player_id")
    .all()
    .map((row) => ({ ...row }));
}

test("T20・T21 片側の戦績がなければ対戦IDと相手の加算も取り消す", async () => {
  using db = setup();
  db.exec("DELETE FROM player_stats WHERE player_id = 'bob'");
  const before = stats(db);
  await assert.rejects(recordResult(sqlite(db), win), /expected two players/);
  assert.deepEqual(stats(db), before);
  assert.deepEqual(db.prepare("SELECT * FROM result_receipts").all(), []);
});

test("T20 同一IDの二重着席は部分更新せず、同じ対戦IDで正しい記録を受け付ける", async () => {
  using db = setup();
  const store = sqlite(db);
  const before = stats(db);
  await assert.rejects(
    recordResult(store, { ...win, players: { A: "alice", B: "alice" } }),
    /expected two players/,
  );
  assert.deepEqual(stats(db), before);
  assert.equal(await recordResult(store, win), "recorded");
});

test("T20 同じ確定結果が同時に届いても初回だけを計上する", async () => {
  using db = setup();
  const store = sqlite(db);
  const responses = await Promise.all(Array.from({ length: 12 }, () => recordResult(store, win)));
  assert.equal(responses.filter((status) => status === "recorded").length, 1);
  assert.equal(responses.filter((status) => status === "duplicate").length, 11);
  const [alice, bob] = stats(db);
  assert.equal(alice.wins, 1);
  assert.equal(bob.losses, 1);
});

test("T11・T20 保存成功後の応答消失と再起動を挟んでも両者に一度だけ反映", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "result-retry-"));
  const path = join(dir.path, "results.sqlite");
  {
    using db = setup(path);
    await assert.rejects(recordResult(sqlite(db, true), win), /response lost/);
  }
  using reopened = new DatabaseSync(path);
  assert.equal(await recordResult(sqlite(reopened), win), "duplicate");
  assert.deepEqual(stats(reopened), [
    { player_id: "alice", wins: 1, losses: 0, draws: 0, streak: 1, best_streak: 1 },
    { player_id: "bob", wins: 0, losses: 1, draws: 0, streak: 0, best_streak: 0 },
  ]);
});

test("T20 同じ対戦IDの勝者や対戦者を差し替えても元の結果は変わらない", async () => {
  using db = setup();
  const store = sqlite(db);
  assert.equal(await recordResult(store, win), "recorded");
  const before = stats(db);
  await assert.rejects(recordResult(store, { ...win, winner: "B" }), /UNIQUE/);
  const reversed = { ...win, players: { A: "bob", B: "alice" } };
  await assert.rejects(recordResult(store, reversed), /UNIQUE/);
  assert.equal(await recordResult(store, win), "duplicate");
  assert.deepEqual(stats(db), before);
});

test("T21 退会後の再送は本人を復活させず相手の集計を維持", async () => {
  using db = setup();
  const store = sqlite(db);
  await recordResult(store, win);
  db.exec("DELETE FROM player_stats WHERE player_id = 'alice'");
  assert.equal(await recordResult(store, win), "duplicate");
  assert.deepEqual(stats(db), [
    { player_id: "bob", wins: 0, losses: 1, draws: 0, streak: 0, best_streak: 0 },
  ]);
});

test("T20 勝→敗の反映を確認してから勝を送ると、遅延再送後も最高連勝は1", async () => {
  using db = setup();
  const store = sqlite(db);
  const loss = { ...win, matchId: "two", winner: "B" } as const;
  await recordResult(store, win);
  await assert.rejects(recordResult(sqlite(db, true), loss), /response lost/);
  assert.equal(await recordResult(store, loss), "duplicate");
  await recordResult(store, { ...win, matchId: "three" });
  assert.equal(await recordResult(store, loss), "duplicate");
  assert.deepEqual(stats(db), [
    { player_id: "alice", wins: 2, losses: 1, draws: 0, streak: 1, best_streak: 1 },
    { player_id: "bob", wins: 1, losses: 2, draws: 0, streak: 0, best_streak: 1 },
  ]);
});

test("T23 無効試合は記録せず連勝を保ち、引き分けは両者に計上して連勝を切る", async () => {
  using db = setup();
  const store = sqlite(db);
  await recordResult(store, win);
  const before = stats(db);
  assert.equal(await recordResult(store, { kind: "invalid", matchId: "void" }), "excluded");
  assert.deepEqual(stats(db), before);
  assert.equal(
    db.prepare("SELECT * FROM result_receipts WHERE match_id = 'void'").get(),
    undefined,
  );
  await recordResult(store, { ...win, matchId: "two" });
  await recordResult(store, { ...win, matchId: "three", winner: null });
  assert.deepEqual(stats(db), [
    { player_id: "alice", wins: 2, losses: 0, draws: 1, streak: 0, best_streak: 2 },
    { player_id: "bob", wins: 0, losses: 2, draws: 1, streak: 0, best_streak: 0 },
  ]);
});
