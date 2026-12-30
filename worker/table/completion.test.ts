import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import type { FinishedResult } from "../accounts/finished.ts";
import { completeMatch } from "./completion.ts";
import { createClock } from "./deadlines.ts";
import type { EndResult, Hand } from "./hand-model.ts";
import type { Lobby } from "./lobby.ts";
import type { Notice } from "./transport.ts";

const lobby: Lobby = {
  roomId: "room",
  mode: "east",
  expiresAt: 1000,
  revision: 0,
  status: "starting",
  ready: { A: true, B: true },
  members: {
    A: { playerId: "alice", reservationId: "ra", nickname: "A" },
    B: { playerId: "bob", reservationId: "rb", nickname: "B" },
  },
};
const result: FinishedResult = {
  kind: "surrender",
  loser: "A",
  at: 1000,
  points: { A: 120_000, B: 80_000 },
  wins: { A: 2, B: 1 },
  chombos: { A: 0, B: 1 },
  durationMs: 1000,
};
const hand: Hand = {
  kind: "cancelled",
  handId: "hand",
  startedAt: 0,
  version: 0,
  match: { mode: "east", handNumber: 1, wins: result.wins, chombos: result.chombos },
  clock: {
    ...createClock("match", { A: 1, B: 1 }),
    result: { kind: "surrender", loser: "A", at: 1000 },
  },
  accepted: [],
  points: [120_000, 80_000],
  deposits: 0,
};

function fixture(t: test.TestContext, outcome: EndResult = result) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  for (const file of [
    "results",
    "guests",
    "seats",
    "invalid",
    "finished",
    "statistics",
    "invalid-reason",
  ])
    db.exec(readFileSync(new URL(`../accounts/${file}.sql`, import.meta.url), "utf8"));
  db.exec(`INSERT INTO players VALUES ('alice','A',1), ('bob','B',1);
    INSERT INTO player_stats (player_id) VALUES ('alice'), ('bob');
    INSERT INTO seat_reservations VALUES
      ('alice','ra','room','A',1000,1,x'01','000001'),
      ('bob','rb','room','B',1000,1,NULL,NULL)`);
  const events: string[] = [];
  const notices: Notice[] = [];
  const fault: {
    sql?: RegExp;
    when?: "before" | "after";
    cleanup?: "before" | "after";
    alarm?: boolean;
  } = {};
  let alarm: number | null = null;
  let scheduled: number | null = null;
  let deleted = false;
  const database = {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          function execute<T>(run: () => T) {
            events.push("sql");
            if (fault.sql?.test(sql) && fault.when === "before") throw Error("injected");
            const value = run();
            if (fault.sql?.test(sql) && fault.when === "after") throw Error("response lost");
            return value;
          }
          return {
            async run() {
              execute(() => statement.run(...values));
            },
            async all() {
              return { results: execute(() => statement.all(...values)) };
            },
            async first<T>() {
              const row = execute(() => statement.get(...values));
              return row ? ({ ...row } as T) : null;
            },
          };
        },
      };
    },
  };
  const storage = {
    async getAlarm() {
      events.push("getAlarm");
      return alarm;
    },
    async setAlarm(at: number) {
      events.push("setAlarm");
      if (fault.alarm) throw Error("alarm");
      scheduled = alarm = at;
    },
  };
  const store = {
    async deleteTableData() {
      events.push("cleanup");
      if (fault.cleanup === "before") throw Error("cleanup");
      deleted = true;
      alarm = null;
      if (fault.cleanup === "after") throw Error("cleanup response lost");
    },
  };
  const publish = (notice: Notice) => {
    events.push("publish");
    notices.push(structuredClone(notice));
  };
  const flow = { outcome: () => outcome };
  const context = { db: database, storage, store, publish };
  const counts = () => ({
    seats: db.prepare("SELECT count(*) AS n FROM seat_reservations").get()!.n,
    receipts: db.prepare("SELECT count(*) AS n FROM result_receipts").get()!.n,
    finished: db.prepare("SELECT count(*) AS n FROM finished_notices").get()!.n,
    invalid: db.prepare("SELECT count(*) AS n FROM invalid_notices").get()!.n,
  });
  const saved: Hand =
    outcome.kind === "invalid" ? { ...hand, clock: { ...hand.clock, result: outcome } } : hand;
  const run = (source: "event" | "recovery" = "event") =>
    completeMatch(context, saved, lobby, flow, source);
  return {
    run,
    events,
    notices,
    fault,
    counts,
    alarm: () => alarm,
    scheduled: () => scheduled,
    deleted: () => deleted,
    setAlarm: (at: number) => {
      alarm = at;
    },
  };
}

test("completion reserves retry before recording, then publishes before cleanup", async (t) => {
  t.mock.method(Date, "now", () => 10_000);
  const f = fixture(t);
  assert.deepEqual(await f.run(), { type: "ended", result });
  assert.equal(f.scheduled(), 30_000);
  assert.equal(f.alarm(), null);
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
  assert.deepEqual(f.events.slice(0, 2), ["getAlarm", "setAlarm"]);
  assert.deepEqual(f.events.slice(-2), ["publish", "cleanup"]);
  assert.deepEqual(f.notices, [{ type: "ended", result }]);
  assert.equal(JSON.stringify(f.notices[0]), JSON.stringify({ type: "ended", result }));
});

test("lost result response stays pending and recovery records the match only once", async (t) => {
  t.mock.method(Date, "now", () => 10_000);
  const f = fixture(t);
  f.fault.sql = /INSERT INTO match_results_scored/;
  f.fault.when = "after";
  assert.deepEqual(await f.run(), { type: "pending", result });
  assert.deepEqual(f.counts(), { seats: 2, receipts: 1, finished: 0, invalid: 0 });
  assert.equal(f.alarm(), 30_000);
  assert.equal(f.events.includes("cleanup"), false);
  delete f.fault.sql;
  assert.deepEqual(await f.run("recovery"), { type: "ended", result });
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
  assert.deepEqual(
    f.notices.map((n) => n.type),
    ["pending", "ended"],
  );
});

test("lost finished-notice response reconciles without reapplying the result", async (t) => {
  const f = fixture(t);
  f.fault.sql = /INSERT OR REPLACE INTO finished_notices/;
  f.fault.when = "after";
  assert.deepEqual(await f.run(), { type: "pending", result });
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
  assert.equal(f.events.includes("cleanup"), false);
  delete f.fault.sql;
  assert.deepEqual(await f.run("recovery"), { type: "ended", result });
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
});

test("recovery errors throw without a pending notice; alarm failure stops before database access", async (t) => {
  const f = fixture(t);
  f.fault.alarm = true;
  await assert.rejects(f.run(), /alarm/);
  assert.equal(f.events.includes("sql"), false);
  assert.deepEqual(f.notices, []);
  f.fault.alarm = false;
  f.fault.sql = /INSERT INTO match_results_scored/;
  f.fault.when = "before";
  await assert.rejects(f.run("recovery"), /Result recovery incomplete/);
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.counts(), { seats: 2, receipts: 0, finished: 0, invalid: 0 });
});

test("an earlier retry alarm is reused", async (t) => {
  t.mock.method(Date, "now", () => 10_000);
  const f = fixture(t);
  f.setAlarm(25_000);
  await f.run();
  assert.equal(f.scheduled(), null);
  assert.equal(f.events.includes("setAlarm"), false);
});

test("invalid release failure in an event returns an unconfirmed ended notice", async (t) => {
  const invalid = { kind: "invalid", reason: "bothMissing", at: 1000 } as const;
  const f = fixture(t, invalid);
  f.fault.sql = /INSERT OR REPLACE INTO invalid_notices/;
  f.fault.when = "before";
  const notice = { type: "ended", result: invalid, releaseUnconfirmed: true } as const;
  assert.deepEqual(await f.run(), notice);
  assert.deepEqual(f.notices, [notice]);
  assert.equal(JSON.stringify(f.notices[0]), JSON.stringify(notice));
  assert.deepEqual(f.counts(), { seats: 2, receipts: 0, finished: 0, invalid: 0 });
  assert.equal(f.events.includes("cleanup"), false);
});

test("invalid release response loss reports unconfirmed before recovery throws", async (t) => {
  const invalid = { kind: "invalid", reason: "serviceFailure", at: 1000 } as const;
  const f = fixture(t, invalid);
  f.fault.sql = /INSERT OR REPLACE INTO invalid_notices/;
  f.fault.when = "after";
  await assert.rejects(f.run("recovery"), /Result recovery incomplete/);
  assert.deepEqual(f.notices, [{ type: "ended", result: invalid, releaseUnconfirmed: true }]);
  assert.deepEqual(f.counts(), { seats: 0, receipts: 0, finished: 0, invalid: 2 });
  assert.equal(f.events.includes("cleanup"), false);
  delete f.fault.sql;
  assert.deepEqual(await f.run("recovery"), { type: "ended", result: invalid });
  assert.deepEqual(f.counts(), { seats: 0, receipts: 0, finished: 0, invalid: 2 });
});

test("cleanup failure propagates after notice and allows the same result to be reconciled", async (t) => {
  const f = fixture(t);
  f.fault.cleanup = "before";
  await assert.rejects(f.run(), /cleanup/);
  assert.deepEqual(f.notices, [{ type: "ended", result }]);
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
  const reserved = f.alarm();
  delete f.fault.cleanup;
  await f.run("recovery");
  assert.ok(reserved);
  assert.equal(f.alarm(), null);
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
  assert.deepEqual(
    f.notices.map((n) => n.type),
    ["ended", "ended"],
  );
});

test("lost cleanup response leaves the deletion complete and propagates failure", async (t) => {
  const f = fixture(t);
  f.fault.cleanup = "after";
  await assert.rejects(f.run(), /cleanup response lost/);
  assert.equal(f.deleted(), true);
  assert.equal(f.alarm(), null);
  assert.deepEqual(f.notices, [{ type: "ended", result }]);
  assert.deepEqual(f.counts(), { seats: 0, receipts: 1, finished: 2, invalid: 0 });
});
