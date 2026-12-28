import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { authenticateGuest, createGuest } from "./guests.ts";
import { recordResult } from "./results.ts";

const now = 1_800_000_000_000;

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  db.exec(readFileSync(new URL("./results.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./guests.sql", import.meta.url), "utf8"));
  return db;
}

function sqlite(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async run() {
              statement.run(...values);
            },
            async all() {
              return { results: statement.all(...values) };
            },
            async first<T>() {
              const row = statement.get(...values);
              return row ? ({ ...row } as T) : null;
            },
          };
        },
      };
    },
  };
}

function assertEmpty(db: DatabaseSync) {
  for (const table of ["players", "sessions", "player_stats"]) {
    assert.deepEqual(db.prepare(`SELECT * FROM ${table}`).all(), []);
  }
}

test("T13 名前は見た目の1〜12文字で数え、結合文字や絵文字を分断しない", async () => {
  using db = setup();
  const store = sqlite(db);
  for (const unit of ["索", "は\u3099", "👩🏽‍💻", "🇯🇵"]) {
    for (const length of [1, 12]) {
      const nickname = unit.repeat(length);
      const issued = await createGuest(store, nickname, now);
      assert.equal(issued?.guest.nickname, nickname);
    }
    assert.ok((await createGuest(store, unit.repeat(13), now)) === null);
  }
});

test("T13 空白・不可視文字だけの名前、制御文字、不正なUnicodeは保存しない", async () => {
  using db = setup();
  const store = sqlite(db);
  for (const name of [
    null,
    1,
    ["雀"],
    "",
    " 　\u00a0",
    "\u200d\ufe0f",
    "雀\u0000士",
    "雀\n士",
    "雀\u0085士",
    "雀\u2028士",
    "雀\u2029士",
    "雀\u202e士",
    "雀\u2066士",
    "雀\u200b士",
    "雀\ud800士",
  ]) {
    assert.ok((await createGuest(store, name, now)) === null);
  }
  assertEmpty(db);
});

test("T13 同名のゲストに別のIDと戦績を発行し、Cookieの秘密はハッシュだけを保存する", async () => {
  using db = setup();
  const store = sqlite(db);
  const a = await createGuest(store, "雀'士", now);
  const b = await createGuest(store, "雀'士", now);
  assert.ok(a && b);
  assert.notEqual(a.guest.playerId, b.guest.playerId);
  assert.notEqual(a.guest.sessionId, b.guest.sessionId);
  assert.notEqual(a.guest.playerId, a.guest.sessionId);
  assert.ok(a.cookie !== b.cookie);
  const [pair, ...attributes] = a.cookie.split("; ");
  assert.ok(/^__Host-guest=[a-f0-9]{64}$/.test(pair));
  assert.deepEqual(attributes.sort(), [
    "HttpOnly",
    "Max-Age=2592000",
    "Path=/",
    "SameSite=Strict",
    "Secure",
  ]);
  const token = pair.split("=")[1];
  const hash = createHash("sha256").update(token).digest();
  const session = db.prepare("SELECT * FROM sessions WHERE session_id = ?").get(a.guest.sessionId);
  assert.ok(session?.token_hash instanceof Uint8Array && hash.equals(session.token_hash));
  assert.ok(!JSON.stringify([session, a.guest]).includes(token));
  assert.deepEqual(await authenticateGuest(store, `other=1; ${pair}; more=a=b`, now), a.guest);
  assert.deepEqual(await authenticateGuest(store, b.cookie.split(";")[0], now), b.guest);

  const players = { A: a.guest.playerId, B: b.guest.playerId };
  assert.equal(
    await recordResult(store, { kind: "valid", matchId: "m", players, winner: "B" }),
    "recorded",
  );
  const stats = db
    .prepare("SELECT * FROM player_stats ORDER BY wins")
    .all()
    .map((row) => ({ ...row }));
  assert.deepEqual(stats, [
    { player_id: players.A, wins: 0, losses: 1, draws: 0, streak: 0, best_streak: 0 },
    { player_id: players.B, wins: 1, losses: 0, draws: 0, streak: 1, best_streak: 1 },
  ]);
});

test("T13・T21 Cookieの欠落・改変・重複を拒否し、公開識別子では認証しない", async () => {
  using db = setup();
  const store = sqlite(db);
  const issued = await createGuest(store, "雀", now);
  assert.ok(issued);
  const pair = issued.cookie.split(";")[0];
  const [key, token] = pair.split("=");
  const changed = `${key}=${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
  for (const cookie of [
    null,
    "",
    `other=${token}`,
    `${key}=${issued.guest.sessionId}`,
    `${key}=${issued.guest.playerId}`,
    changed,
    `${pair}=`,
    `${key} =${token}`,
    `${pair}; ${key} =${token}`,
    `${pair}; ${pair}`,
    `${changed}; ${pair}`,
    `${pair}; ${changed}`,
    `${pair}; ${key}`,
    `${key}=; ${pair}`,
  ]) {
    assert.ok((await authenticateGuest(store, cookie, now)) === null);
  }
});

test("T13 再起動後も期限の1ms前まで復帰でき、照合で期限を延長しない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "guests-"));
  const path = join(dir.path, "accounts.sqlite");
  let issued;
  {
    using db = setup(path);
    issued = await createGuest(sqlite(db), "雀", now);
  }
  assert.ok(issued);
  const { guest, cookie } = issued;
  const pair = cookie.split(";")[0];
  const expiresAt = now + 2_592_000_000;
  assert.equal(guest.expiresAt, expiresAt);
  using reopened = new DatabaseSync(path);
  const store = sqlite(reopened);
  assert.deepEqual(await authenticateGuest(store, pair, expiresAt - 1), guest);
  assert.equal(await authenticateGuest(store, pair, expiresAt), null);
  assert.equal(await authenticateGuest(store, pair, expiresAt + 1), null);
  assert.equal(reopened.prepare("SELECT total_changes() AS writes").get()?.writes, 0);
});

test("T21 本人の世代変更・個別セッション削除・本人削除で旧Cookieは失効する", async () => {
  using db = setup();
  const store = sqlite(db);
  for (const revoke of [
    "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
    "DELETE FROM sessions WHERE player_id = ?",
    "DELETE FROM players WHERE player_id = ?",
  ]) {
    const issued = await createGuest(store, "雀", now);
    assert.ok(issued);
    const pair = issued.cookie.split(";")[0];
    assert.deepEqual(await authenticateGuest(store, pair, now), issued.guest);
    db.prepare(revoke).run(issued.guest.playerId);
    assert.equal(await authenticateGuest(store, pair, now), null);
  }
});

test("T13 戦績初期化の失敗は本人とセッションも取り消し、照合障害は未認証と区別する", async () => {
  using db = setup();
  const store = sqlite(db);
  db.exec(`CREATE TRIGGER fail_stats BEFORE INSERT ON player_stats
           BEGIN SELECT RAISE(ABORT, 'stats unavailable'); END`);
  await assert.rejects(createGuest(store, "雀", now), /stats unavailable/);
  assertEmpty(db);
  db.exec("DROP TRIGGER fail_stats");
  const issued = await createGuest(store, "雀", now);
  assert.ok(issued);
  db.exec("DROP TABLE sessions");
  await assert.rejects(authenticateGuest(store, issued.cookie.split(";")[0], now), /no such table/);
});
