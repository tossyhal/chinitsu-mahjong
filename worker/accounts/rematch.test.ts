import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { finishMatch, type FinishedResult } from "./finished.ts";
import { createGuest } from "./guests.ts";
import { releaseInvalid } from "./invalid.ts";
import { rematchPair, rematchState, respondToRematch } from "./rematch.ts";
import { purgeExpired } from "./retention.ts";
import {
  confirmSeat,
  createRoom,
  currentHostCode,
  currentSeat,
  releaseSeat,
  reserveSeat,
  type GameMode,
} from "./seats.ts";

const ended = 1_800_000_000_000;
const released = ended + 31 * 60_000;
const deadline = released + 60_000;
const result: FinishedResult = {
  kind: "settled",
  loser: null,
  at: ended,
  points: { A: 100_000, B: 100_000 },
  wins: { A: 0, B: 0 },
  chombos: { A: 0, B: 0 },
  durationMs: 50_000,
};

function migrate(db: DatabaseSync) {
  const script = readFileSync(".mise/tasks/db-local", "utf8");
  for (const [, path] of script.matchAll(/^cp (worker\/accounts\/[^ ]+\.sql) /gm))
    db.exec(readFileSync(path, "utf8"));
}

function sqlite(db: DatabaseSync, loseResponse = false) {
  return {
    prepare(sql: string) {
      const statement = db.prepare(sql);
      return {
        bind(...values: SQLInputValue[]) {
          return {
            async run() {
              statement.run(...values);
              if (loseResponse) throw new Error("response lost");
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
    async batch(statements: { run(): Promise<void> }[]) {
      for (const statement of statements) await statement.run();
    },
  };
}

function setClock(db: DatabaseSync, clock: { now: number }) {
  db.function("unixepoch", (precision) => {
    assert.equal(precision, "subsec");
    return clock.now / 1000;
  });
}

async function fixture(db: DatabaseSync, mode: GameMode = "east") {
  migrate(db);
  const clock = { now: released };
  setClock(db, clock);
  const store = sqlite(db);
  const a = await createGuest(store, "東", ended);
  const b = await createGuest(store, "西", ended);
  assert.ok(a && b);
  const host = await createRoom(store, a.guest, ended, mode);
  assert.ok(host && (await confirmSeat(store, host.reservation)));
  const { roomId } = host.reservation;
  const visitor = await reserveSeat(store, b.guest, roomId, { code: host.code }, ended);
  assert.ok(visitor && (await confirmSeat(store, visitor)));
  const members = { A: host.reservation, B: visitor };
  const finish = () => finishMatch(store, roomId, "match", members, result, mode);
  return { store, clock, roomId, members, A: a.guest, B: b.guest, finish };
}

test("T10 戦績反映が終了通知の寿命を超えて遅れても、両席解放から60秒だけ再戦を受け付ける", async () => {
  using db = new DatabaseSync(":memory:");
  const { finish, roomId, clock, store, A } = await fixture(db);
  assert.deepEqual(await rematchState(store, A, roomId), { status: "closed" });
  await finish();
  assert.equal(db.prepare("SELECT count(*) n FROM seat_reservations").get()?.n, 0);
  await purgeExpired(store, released);
  assert.equal(db.prepare("SELECT count(*) n FROM finished_notices").get()?.n, 0);
  assert.deepEqual(await rematchState(store, A, null), {
    status: "open",
    roomId,
    expiresAt: deadline,
    mode: "east",
  });
  const query = db.prepare("SELECT expires_at, mode FROM rematch_offers WHERE room_id = ?");
  assert.deepEqual({ ...query.get(roomId) }, { expires_at: deadline, mode: "east" });
  clock.now += 30_000;
  await finish();
  assert.equal(query.get(roomId)?.expires_at, deadline);
  await purgeExpired(store, deadline + 59_999);
  assert.ok(query.get(roomId));
  await purgeExpired(store, deadline + 60_000);
  assert.equal(query.get(roomId), undefined);
  await finish();
  assert.equal(query.get(roomId), undefined);
});

function counts(db: DatabaseSync) {
  return {
    ...db
      .prepare(`SELECT starts, (SELECT count(*) FROM seat_reservations) AS seats,
    (SELECT count(*) FROM rematch_offers) AS offers FROM admission_capacity`)
      .get(),
  };
}

const pending = { starts: 0, seats: 0, offers: 1 };
const started = { starts: 1, seats: 2, offers: 0 };

for (const mode of ["deathmatch", "east", "half"] as const) {
  test(`T10 ${mode} 59.999秒で成立、応答消失や日付変更後の再送でも同じ新卓・同じ2席のみ`, async () => {
    using db = new DatabaseSync(":memory:");
    const { finish, clock, store, A, B, roomId, members } = await fixture(db, mode);
    await finish();
    const accept = (guest: typeof A) => respondToRematch(store, guest, roomId, "accept", clock.now);
    assert.equal((await accept(B))?.status, "waiting");
    assert.equal((await accept(B))?.status, "waiting");
    assert.equal((await rematchState(store, A, roomId))?.status, "offered");
    assert.deepEqual(counts(db), pending);
    clock.now = deadline - 1;
    await assert.rejects(
      respondToRematch(sqlite(db, true), A, roomId, "accept", clock.now),
      /response lost/,
    );
    clock.now = deadline;
    const next = await accept(A);
    assert.ok(next?.status === "started" && next.roomId !== roomId);
    assert.deepEqual(counts(db), started);
    assert.deepEqual(await rematchState(store, A, null), next);
    clock.now += 86_400_000;
    await finish();
    assert.deepEqual(await accept(B), next);
    assert.deepEqual(await respondToRematch(store, A, roomId, "decline", clock.now), next);
    for (const seat of ["A", "B"] as const) {
      const record = await currentSeat(store, members[seat].playerId);
      assert.ok(record?.confirmed && record.roomId === next.roomId && record.mode === mode);
      assert.equal(record.seat, seat);
      assert.notEqual(record.reservationId, members[seat].reservationId);
      if (seat === "A") assert.equal(await currentHostCode(store, A, record, deadline - 1), null);
    }
    assert.deepEqual(counts(db), started);
  });
}

test("T10 別接続で同時に同意しても同じ卓を返し、再戦の終了後は旧卓の操作を拒否する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "rematch-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = new DatabaseSync(path);
  const { finish, clock, store, A, B, roomId } = await fixture(db);
  await finish();
  using second = new DatabaseSync(path);
  setClock(second, clock);
  const [first, other] = await Promise.all([
    respondToRematch(store, A, roomId, "accept", released),
    respondToRematch(sqlite(second), B, roomId, "accept", released),
  ]);
  assert.ok(first?.status === "started");
  assert.deepEqual(first, other);
  assert.deepEqual(counts(db), started);
  const a = await currentSeat(store, A.playerId);
  const b = await currentSeat(store, B.playerId);
  assert.ok(a && b);
  await finishMatch(store, first.roomId, "next", { A: a, B: b }, result, "east");
  await finish();
  for (const choice of ["accept", "decline"] as const)
    assert.equal((await respondToRematch(store, A, roomId, choice, released))?.status, "closed");
  assert.equal((await rematchState(store, B, first.roomId))?.status, "open");
  assert.deepEqual(counts(db), { ...pending, starts: 1 });
});

test("T10/T22 計上済みの再戦に限り、両席の現在の予約と名前を復元できる", async () => {
  using db = new DatabaseSync(":memory:");
  const { finish, store, A, B, roomId, members } = await fixture(db);
  assert.equal(await rematchPair(store, members.A), null);
  await finish();
  await respondToRematch(store, B, roomId, "accept", released);
  db.prepare("UPDATE players SET nickname = '北' WHERE player_id = ?").run(B.playerId);
  const next = await respondToRematch(store, A, roomId, "accept", released);
  assert.ok(next?.status === "started");
  const a = await currentSeat(store, A.playerId);
  const b = await currentSeat(store, B.playerId);
  assert.ok(a && b);
  const expected = {
    mode: "east",
    members: {
      A: { playerId: A.playerId, reservationId: a.reservationId, nickname: "東" },
      B: { playerId: B.playerId, reservationId: b.reservationId, nickname: "北" },
    },
  };
  assert.deepEqual(await rematchPair(store, a), expected);
  assert.deepEqual(await rematchPair(store, b), expected);
  assert.equal(await rematchPair(store, { ...a, roomId }), null);
  assert.equal(await rematchPair(store, { ...a, reservationId: b.reservationId }), null);
  assert.equal(await rematchPair(store, { ...a, playerId: B.playerId }), null);
  db.exec("UPDATE seat_reservations SET start_host = 'other' WHERE seat = 'B'");
  assert.equal(await rematchPair(store, b), null);
  db.prepare("UPDATE seat_reservations SET start_host = ? WHERE seat = 'B'").run(a.reservationId);
  await releaseSeat(store, b);
  assert.equal(await rematchPair(store, a), null);
});

test("T10 反映前・期限ちょうどの要求、古い受付や本人以外の同意・辞退は無効", async () => {
  using db = new DatabaseSync(":memory:");
  const { finish, clock, store, A, B, roomId } = await fixture(db);
  await finish();
  const other = await createGuest(store, "他", released);
  assert.ok(other);
  for (const choice of ["accept", "decline"] as const) {
    assert.equal(
      (await respondToRematch(store, other.guest, roomId, choice, released))?.status,
      "closed",
    );
    assert.equal((await respondToRematch(store, A, "old", choice, released))?.status, "closed");
    assert.equal(
      await respondToRematch(store, { ...A, sessionId: B.sessionId }, roomId, choice, released),
      null,
    );
    assert.equal(
      await respondToRematch(store, { ...A, generation: 2 }, roomId, choice, released),
      null,
    );
  }
  assert.equal((await respondToRematch(store, A, roomId, "accept", released))?.status, "waiting");
  await respondToRematch(store, B, roomId, "accept", released - 1);
  assert.deepEqual(counts(db), pending);
  clock.now = deadline;
  assert.equal((await respondToRematch(store, B, roomId, "accept", deadline))?.status, "expired");
  assert.deepEqual(counts(db), pending);
});

test("T10/T22 59.999秒の受付後に容量照会中に期限・巡回・UTC日界を跨いでも受付日に1回だけ計上する", async () => {
  using db = new DatabaseSync(":memory:");
  const { finish, clock, store, A, B, roomId } = await fixture(db);
  const day = Math.ceil(released / 86_400_000);
  const midnight = day * 86_400_000;
  clock.now = midnight - 60_000;
  await finish();
  assert.equal((await respondToRematch(store, A, roomId, "accept", clock.now))?.status, "waiting");
  clock.now = midnight - 1;
  const last = respondToRematch(store, B, roomId, "accept", clock.now);
  clock.now = midnight;
  await purgeExpired(store, clock.now);
  assert.equal((await last)?.status, "started");
  assert.deepEqual(counts(db), started);
  assert.equal(db.prepare("SELECT day FROM admission_capacity").get()?.day, day - 1);
});

test("T10 同意の途中の辞退・別卓着席・退会で不成立、退出や戦績再送でも復活しない", async () => {
  for (const cancel of ["decline", "seat", "delete"]) {
    using db = new DatabaseSync(":memory:");
    const { finish, store, A, B, roomId } = await fixture(db);
    await finish();
    await respondToRematch(store, A, roomId, "accept", released);
    const concurrent = respondToRematch(store, B, roomId, "accept", released);
    if (cancel === "decline") {
      await respondToRematch(store, A, roomId, "decline", released);
    } else if (cancel === "seat") {
      db.prepare(`INSERT INTO seat_reservations (player_id, room_id, reservation_id, seat, expires_at)
        VALUES (?, 'other', 'different', 'B', ?)`).run(A.playerId, deadline);
      const seat = await currentSeat(store, A.playerId);
      assert.ok(seat && (await releaseSeat(store, seat)));
    } else db.prepare("DELETE FROM players WHERE player_id = ?").run(A.playerId);
    assert.equal((await concurrent)?.status, "closed");
    if (cancel !== "delete") await finish();
    assert.equal((await respondToRematch(store, B, roomId, "accept", released))?.status, "closed");
    assert.deepEqual(counts(db), { ...pending, offers: 0 });
  }
});

test("T10/T17 最初の同意後に失効したセッションで再戦を成立させない", async () => {
  for (const change of [
    "DELETE FROM sessions WHERE player_id = ?",
    "UPDATE players SET session_generation = 2 WHERE player_id = ?",
    `UPDATE sessions SET expires_at = ${released} WHERE player_id = ?`,
  ]) {
    using db = new DatabaseSync(":memory:");
    const { finish, store, A, B, roomId } = await fixture(db);
    await finish();
    await respondToRematch(store, A, roomId, "accept", released);
    db.prepare(change).run(A.playerId);
    assert.equal(await rematchState(store, A, roomId), null);
    assert.equal((await respondToRematch(store, B, roomId, "accept", released))?.status, "waiting");
    assert.deepEqual(counts(db), pending);
  }
});

test("T10 無効試合では再戦を受け付けない", async () => {
  using db = new DatabaseSync(":memory:");
  const { store, A, roomId, members } = await fixture(db);
  await releaseInvalid(store, roomId, [members.A.reservationId, members.B.reservationId], ended);
  assert.equal((await respondToRematch(store, A, roomId, "accept", released))?.status, "closed");
  assert.deepEqual(counts(db), { ...pending, offers: 0 });
});

test("T22 2席目や計上の障害で全体を戻し、再送時にだけ成立する", async () => {
  for (const failure of [
    "INSERT ON seat_reservations WHEN NEW.seat='B'",
    "UPDATE ON admission_capacity",
  ]) {
    using db = new DatabaseSync(":memory:");
    const { finish, store, A, B, roomId } = await fixture(db);
    await finish();
    await respondToRematch(store, A, roomId, "accept", released);
    db.exec(
      `CREATE TRIGGER fault BEFORE ${failure} BEGIN SELECT RAISE(ABORT, 'injected failure'); END`,
    );
    const accept = () => respondToRematch(store, B, roomId, "accept", released);
    await assert.rejects(accept(), /injected failure/);
    assert.deepEqual(counts(db), pending);
    assert.equal((await rematchState(store, A, roomId))?.status, "waiting");
    db.exec("DROP TRIGGER fault");
    assert.equal((await accept())?.status, "started");
    assert.deepEqual(counts(db), started);
  }
});

test("T22 同時卓数・日次・次局予備・照会後の予算変更を拒否し、同時同意は1卓分だけ計上", async () => {
  using db = new DatabaseSync(":memory:");
  const { finish, store, A, B, roomId } = await fixture(db);
  await finish();
  const day = Math.floor(released / 86_400_000);
  const resources = [{ remaining: 10, reserved: 2, perMatch: 8, perNextHand: 1, perResume: 1 }];
  const set = (matches: number, tables: number, hands: number) =>
    db
      .prepare("UPDATE admission_capacity SET budget = ?, next_hand_day = ?, next_hands = ?")
      .run(JSON.stringify({ day, matches, tables, resources }), day, hands);
  const accept = (guest: typeof A) => respondToRematch(store, guest, roomId, "accept", released);
  set(1, 1, 0);
  assert.equal((await accept(A))?.status, "waiting");
  const concurrent = accept(B);
  set(1, 0, 0);
  assert.equal((await concurrent)?.status, "capacity");
  for (const limits of [
    [1, 0, 0],
    [0, 1, 0],
    [1, 1, 1],
  ]) {
    set(limits[0], limits[1], limits[2]);
    assert.equal((await accept(B))?.status, "capacity");
    assert.deepEqual(counts(db), pending);
  }
  set(1, 1, 0);
  const [first, second] = await Promise.all([accept(B), accept(B)]);
  assert.equal(first?.status, "started");
  assert.deepEqual(first, second);
  assert.deepEqual(counts(db), started);
});
