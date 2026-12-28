import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { admit, hasCapacity } from "./admission.ts";
import { createGuest } from "./guests.ts";
import { previewRoom, reserveSeat } from "./seats.ts";

const now = 1_800_000_000_000;

function setup(path = ":memory:") {
  const db = new DatabaseSync(path);
  for (const name of ["results", "guests", "seats", "admission", "room-mode"]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  db.exec("INSERT INTO players VALUES ('a', '雀', 1), ('b', '雀', 1)");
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

test("別接続で作成を競っても5件までで、超過分を書き込まない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "admission-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using other = new DatabaseSync(path);
  const stores = [sqlite(db), sqlite(other)];
  const requests = Array.from({ length: 10 }, (_, i) => admit(stores[i % 2], "a", "create", now));
  assert.equal((await Promise.all(requests)).filter(Boolean).length, 5);
  for (const connection of [db, other]) {
    const writes = connection.prepare("SELECT total_changes()");
    const before = writes.get();
    assert.equal(await admit(sqlite(connection), "a", "create", now + 59_999), false);
    assert.deepEqual(writes.get(), before);
  }
});

test("分境界で枠を更新し、遅着した旧窓の要求では巻き戻さない", async () => {
  using db = setup();
  const store = sqlite(db);
  for (let i = 0; i < 5; i++) assert.ok(await admit(store, "a", "create", now + 59_999));
  assert.ok(await admit(store, "a", "create", now + 60_000));
  const writes = db.prepare("SELECT total_changes()");
  const before = writes.get();
  assert.equal(await admit(store, "a", "create", now + 59_999), false);
  assert.deepEqual(writes.get(), before);
  for (let i = 0; i < 4; i++) assert.ok(await admit(store, "a", "create", now + 60_001));
  assert.equal(await admit(store, "a", "create", now + 60_001), false);
});

test("招待の確認と参加は照合前に同じ12回枠を使い、失敗しても枠を戻さない", async () => {
  using db = setup();
  const store = sqlite(db);
  const issued = await createGuest(store, "雀", now);
  assert.ok(issued);
  const { guest } = issued;
  for (let i = 0; i < 6; i++) {
    assert.ok(await admit(store, guest.playerId, "invite", now));
    assert.equal(await previewRoom(store, { code: "123456" }, now), null);
    assert.ok(await admit(store, guest.playerId, "invite", now));
    assert.equal(await reserveSeat(store, guest, "absent", { token: "a".repeat(64) }, now), null);
  }
  assert.equal(await admit(store, guest.playerId, "invite", now), false);
  assert.ok(await admit(store, guest.playerId, "connect", now));
});

test("本人と種別ごとに枠を分け、窓が進んでも本人ごとに最大3行で削除時に残さない", async () => {
  using db = setup();
  const store = sqlite(db);
  for (const time of [now, now + 60_000]) {
    for (const [kind, limit] of [
      ["create", 5],
      ["invite", 12],
      ["connect", 15],
    ] as const) {
      for (let i = 0; i < limit; i++) assert.ok(await admit(store, "a", kind, time));
      assert.equal(await admit(store, "a", kind, time), false);
      assert.ok(await admit(store, "b", kind, time));
    }
  }
  const count = db.prepare("SELECT count(*) AS rows FROM admission_windows WHERE player_id = ?");
  assert.equal(count.get("a")?.rows, 3);
  db.exec("DELETE FROM players WHERE player_id = 'a'");
  assert.equal(count.get("a")?.rows, 0);
  assert.equal(count.get("b")?.rows, 3);
  await assert.rejects(admit(store, "a", "create", now), /FOREIGN KEY/);
});

test("T22 進行卓の予備を残せないときや日次・同時卓枠がないときも復帰を優先する", () => {
  const writes = { remaining: 500, reserved: 90, perMatch: 410, perResume: 2 };
  const requests = { remaining: 20, reserved: 5, perMatch: 15, perResume: 1 };
  const budget = { matchesLeft: 1, tablesLeft: 1, resources: [writes, requests] };
  const kinds = ["create", "start", "rematch"] as const;
  for (const kind of kinds) assert.ok(hasCapacity(kind, budget));
  for (const limited of [
    { ...budget, matchesLeft: 0 },
    { ...budget, tablesLeft: 0 },
    { ...budget, resources: [{ ...writes, remaining: 499 }, requests] },
    { ...budget, resources: [writes, { ...requests, remaining: 1 }] },
  ]) {
    for (const kind of kinds) assert.equal(hasCapacity(kind, limited), false);
    assert.ok(hasCapacity("resume", limited));
  }
  assert.equal(hasCapacity("create", { ...budget, resources: [] }), false);
  const exhausted = { ...budget, resources: [{ ...writes, remaining: 1 }] };
  assert.equal(hasCapacity("resume", exhausted), false);
});

test("T22 20判断で40行とAlarm1回を毎局見込むと、500 DAUの計画値には収まらない", () => {
  const perMatch = (40 + 1) * 10;
  const matches = 500 / 2;
  assert.equal(perMatch * matches, 102_500);
  const writes = { remaining: 80_000 / matches, reserved: 0, perMatch, perResume: 2 };
  const budget = { matchesLeft: 1, tablesLeft: 1, resources: [writes] };
  assert.equal(hasCapacity("start", budget), false);
  assert.ok(hasCapacity("resume", budget));
});
