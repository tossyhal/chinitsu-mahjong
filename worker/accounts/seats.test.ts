import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { URL } from "node:url";
import { authenticateGuest, createGuest, renameGuest } from "./guests.ts";
import {
  confirmSeat,
  createRoom,
  currentHostCode,
  currentSeat,
  previewRoom,
  releaseSeat,
  reserveSeat,
} from "./seats.ts";

const now = 1_800_000_000_000;
const expiresAt = now + 1_800_000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function setup(path = ":memory:", migrated = true) {
  const db = new DatabaseSync(path);
  for (const name of ["results", "guests", "seats", "nickname-version"]) {
    db.exec(readFileSync(new URL(`./${name}.sql`, import.meta.url), "utf8"));
  }
  if (migrated) db.exec(readFileSync(new URL("./room-mode.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./capacity.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("./next-hand.sql", import.meta.url), "utf8"));
  return db;
}

function sqlite(db: DatabaseSync, loseReply = false) {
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
              if (loseReply && !sql.trimStart().startsWith("SELECT")) throw new Error("reply lost");
              return row ? ({ ...row } as T) : null;
            },
          };
        },
      };
    },
  };
}

async function guest(db: DatabaseSync) {
  const issued = await createGuest(sqlite(db), "雀", now);
  assert.ok(issued);
  return issued.guest;
}

test("T10/T12 有効なセッションと確定済みの予約を持つ部屋主だけが既存コードを読める", async () => {
  using db = setup();
  const store = sqlite(db);
  const host = await guest(db);
  const visitor = await guest(db);
  const room = await createRoom(store, host, now);
  assert.ok(room);
  const { reservation } = room;
  const read = (subject = host, held = reservation, at = now) =>
    currentHostCode(store, subject, held, at);

  assert.ok((await read()) === null);
  assert.ok(await confirmSeat(store, reservation));
  assert.ok((await read()) === room.code);
  assert.ok((await read(host, reservation, expiresAt - 1)) === room.code);
  assert.ok((await read(host, reservation, expiresAt)) === null);
  assert.ok((await read(visitor, reservation)) === null);
  assert.ok((await read({ ...host, sessionId: visitor.sessionId })) === null);
  assert.ok((await read({ ...host, generation: host.generation + 1 })) === null);
  assert.ok((await read({ ...host, nickname: "別名" })) === null);
  for (const stale of [
    { ...reservation, playerId: visitor.playerId },
    { ...reservation, roomId: crypto.randomUUID() },
    { ...reservation, reservationId: crypto.randomUUID() },
    { ...reservation, seat: "B" as const },
  ]) {
    assert.ok((await read(host, stale)) === null);
  }
  const other = await reserveSeat(store, visitor, reservation.roomId, { code: room.code }, now);
  assert.ok(other && (await confirmSeat(store, other)));
  assert.ok((await read(host, reservation)) === room.code);
  assert.ok((await read(visitor, other)) === null);
  db.prepare("UPDATE seat_reservations SET reservation_id = ? WHERE player_id = ?").run(
    crypto.randomUUID(),
    host.playerId,
  );
  assert.ok((await read()) === null);
});

test("T12/T13 卓の応答までに期限切れ・世代交代・失効した本人へコードを返さない", async () => {
  using db = setup();
  const store = sqlite(db);
  const host = await guest(db);
  const room = await createRoom(store, host, now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  for (const revoke of [
    `UPDATE sessions SET expires_at = ${now} WHERE player_id = ?`,
    "UPDATE players SET session_generation = session_generation + 1 WHERE player_id = ?",
    "UPDATE sessions SET generation = generation + 1 WHERE player_id = ?",
    "DELETE FROM sessions WHERE player_id = ?",
    "UPDATE players SET nickname = '別名' WHERE player_id = ?",
    "UPDATE seat_reservations SET confirmed = 0 WHERE player_id = ?",
    `UPDATE seat_reservations SET expires_at = ${now} WHERE player_id = ?`,
    "DELETE FROM seat_reservations WHERE player_id = ?",
  ]) {
    db.exec("SAVEPOINT change_before_lookup");
    db.prepare(revoke).run(host.playerId);
    assert.ok((await currentHostCode(store, host, room.reservation, now)) === null);
    db.exec("ROLLBACK TO change_before_lookup; RELEASE change_before_lookup");
  }
  assert.ok((await currentHostCode(store, host, room.reservation, now)) === room.code);
  db.exec("DROP TABLE seat_reservations");
  await assert.rejects(currentHostCode(store, host, room.reservation, now), /no such table/);
});

test("T10/T22 作成応答の消失後も確定した同じ予約からコードだけを回復する", async () => {
  using db = setup();
  const store = sqlite(db);
  const host = await guest(db);
  await assert.rejects(createRoom(sqlite(db, true), host, now), /reply lost/);
  const pending = await currentSeat(store, host.playerId);
  assert.ok(pending && !pending.confirmed);
  assert.ok((await currentHostCode(store, host, pending, now)) === null);
  await assert.rejects(confirmSeat(sqlite(db, true), pending), /reply lost/);
  const recovered = await currentHostCode(store, host, pending, now);
  const stored = db
    .prepare("SELECT code FROM seat_reservations WHERE player_id = ?")
    .get(host.playerId);
  assert.ok(
    typeof recovered === "string" && /^\d{6}$/.test(recovered) && recovered === stored?.code,
  );
});

test("T10 全モードを招待と双方の予約に維持し、形式を省略した作成はデスマッチにする", async () => {
  for (const mode of [undefined, "deathmatch", "east", "half"] as const) {
    using db = setup();
    const store = sqlite(db);
    const host = await guest(db);
    const visitor = await guest(db);
    const room = await createRoom(store, host, now, mode);
    assert.ok(room);
    const expected = mode ?? "deathmatch";
    assert.equal(room.reservation.mode, expected);
    assert.equal((await currentSeat(store, host.playerId))?.mode, expected);
    assert.ok(await confirmSeat(store, room.reservation));
    for (const invite of [{ token: room.token }, { code: room.code }]) {
      assert.equal((await previewRoom(store, invite, now))?.mode, expected);
      const seat = await reserveSeat(store, visitor, room.reservation.roomId, invite, now);
      assert.ok(seat);
      assert.equal(seat.mode, expected);
      assert.equal((await currentSeat(store, visitor.playerId))?.mode, expected);
      assert.ok(await releaseSeat(store, seat));
    }
  }
});

test("移行前の両席をデスマッチとして維持し、不明な形式はDBでも拒否する", async () => {
  using db = setup(":memory:", false);
  const host = await guest(db);
  const visitor = await guest(db);
  db.prepare(`INSERT INTO seat_reservations
    (player_id, reservation_id, room_id, seat, expires_at, confirmed, token_hash, code)
    VALUES (?, 'host-reservation', 'old-room', 'A', ?, 1, x'01', '123456'),
           (?, 'guest-reservation', 'old-room', 'B', ?, 1, NULL, NULL)`).run(
    host.playerId,
    expiresAt,
    visitor.playerId,
    expiresAt,
  );
  db.exec(readFileSync(new URL("./room-mode.sql", import.meta.url), "utf8"));
  const store = sqlite(db);
  assert.equal((await currentSeat(store, host.playerId))?.mode, "deathmatch");
  assert.equal((await currentSeat(store, visitor.playerId))?.mode, "deathmatch");
  assert.throws(() => db.exec("UPDATE seat_reservations SET mode = 'unknown'"), /CHECK/);
  assert.throws(() => db.exec("UPDATE seat_reservations SET mode = NULL"), /NOT NULL/);
  db.prepare("DELETE FROM seat_reservations WHERE player_id = ?").run(visitor.playerId);
  assert.equal((await previewRoom(store, { code: "123456" }, now))?.mode, "deathmatch");
  assert.equal(
    (await reserveSeat(store, visitor, "old-room", { code: "123456" }, now))?.mode,
    "deathmatch",
  );
});

test("T10・T22 作成と同時に一席を確保し、再起動や期限経過だけで未確定・確定席を上書きしない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "seats-"));
  const path = join(dir.path, "accounts.sqlite");
  let issued, host;
  {
    using db = setup(path);
    host = await guest(db);
    issued = await createRoom(sqlite(db), host, now);
    assert.ok(issued);
    assert.match(issued.code, /^\d{6}$/);
    assert.match(issued.token, /^[0-9a-f]{64}$/);
    const row = db.prepare("SELECT * FROM seat_reservations").get();
    const hash = createHash("sha256").update(issued.token).digest();
    assert.ok(row?.token_hash instanceof Uint8Array && hash.equals(row.token_hash));
    assert.ok(!JSON.stringify(row).includes(issued.token));
  }
  using db = new DatabaseSync(path);
  const store = sqlite(db);
  const { reservation } = issued;
  const { playerId } = host;
  assert.match(reservation.roomId, uuid);
  assert.match(reservation.reservationId, uuid);
  assert.notEqual(reservation.roomId, reservation.reservationId);
  assert.deepEqual(reservation, {
    roomId: reservation.roomId,
    reservationId: reservation.reservationId,
    playerId,
    seat: "A",
    mode: "deathmatch",
    expiresAt,
    confirmed: false,
  });
  assert.deepEqual(await currentSeat(store, playerId), reservation);
  assert.equal(await createRoom(store, host, expiresAt), null);
  assert.ok(await confirmSeat(store, reservation));
  assert.ok(await confirmSeat(store, reservation));
  assert.equal(await createRoom(store, host, expiresAt + 1), null);
  assert.deepEqual(await currentSeat(store, playerId), { ...reservation, confirmed: true });
  assert.ok(await releaseSeat(store, reservation));
  assert.equal(await currentSeat(store, playerId), null);
});

test("T10 部屋主確定後の空席だけを案内し、同名の別人はURL・コードどちらからでも参加できる", async () => {
  using db = setup();
  const store = sqlite(db);
  const host = await guest(db);
  const other = await guest(db);
  const room = await createRoom(store, host, now);
  assert.ok(room);
  const { token, code, reservation } = room;
  const { roomId } = reservation;
  assert.equal(await previewRoom(store, { token }, now), null);
  assert.equal(await reserveSeat(store, other, roomId, { code }, now), null);
  assert.ok(await confirmSeat(store, reservation));
  for (const invite of [{ token }, { code }]) {
    const writes = db.prepare("SELECT total_changes() AS writes");
    const before = writes.get();
    assert.deepEqual(await previewRoom(store, invite, now), {
      roomId,
      nickname: host.nickname,
      expiresAt,
      mode: "deathmatch",
    });
    assert.deepEqual(writes.get(), before);
    assert.equal(await currentSeat(store, other.playerId), null);
    assert.equal(await reserveSeat(store, host, roomId, invite, now), null);
    assert.equal(await reserveSeat(store, other, crypto.randomUUID(), invite, now), null);
    assert.equal(await previewRoom(store, invite, expiresAt), null);
    assert.equal(await reserveSeat(store, other, roomId, invite, expiresAt), null);
    const b = await reserveSeat(store, other, roomId, invite, expiresAt - 1);
    assert.ok(b);
    assert.match(b.reservationId, uuid);
    assert.deepEqual(b, {
      reservationId: b.reservationId,
      roomId,
      seat: "B",
      playerId: other.playerId,
      mode: "deathmatch",
      expiresAt,
      confirmed: false,
    });
    assert.equal(await previewRoom(store, invite, expiresAt - 1), null);
    assert.ok(await confirmSeat(store, b));
    assert.deepEqual(await currentSeat(store, other.playerId), { ...b, confirmed: true });
    assert.ok(await releaseSeat(store, b));
  }
});

test("T10 別接続で同時参加しても、一人が両卓を取れず、同じ空席にも一人しか入れない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "seats-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using otherDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(otherDb);
  const a = await createRoom(left, await guest(db), now);
  const b = await createRoom(right, await guest(db), now);
  assert.ok(a && b);
  assert.ok(await confirmSeat(left, a.reservation));
  assert.ok(await confirmSeat(right, b.reservation));
  const first = await guest(db);
  const second = await guest(db);
  const samePlayer = await Promise.all([
    reserveSeat(left, first, a.reservation.roomId, { token: a.token }, now),
    reserveSeat(right, first, b.reservation.roomId, { token: b.token }, now),
  ]);
  const taken = samePlayer.find((seat) => seat !== null);
  assert.ok(taken && samePlayer.includes(null));
  assert.equal(await createRoom(left, first, now), null);
  assert.ok(await releaseSeat(right, taken));
  const sameSeat = await Promise.all([
    reserveSeat(left, first, a.reservation.roomId, { code: a.code }, now),
    reserveSeat(right, second, a.reservation.roomId, { token: a.token }, now),
  ]);
  const winner = sameSeat.find((seat) => seat !== null);
  assert.ok(winner && sameSeat.includes(null));
  assert.deepEqual(await currentSeat(right, winner.playerId), winner);
  assert.equal(
    await reserveSeat(left, await guest(db), a.reservation.roomId, { code: a.code }, now),
    null,
  );
});

test("T10・T22 同じ部屋・本人の再入席でも旧予約は確定・解放できず、部屋主の解放は相手を消さない", async () => {
  using db = setup();
  const store = sqlite(db);
  const room = await createRoom(store, await guest(db), now);
  assert.ok(room);
  const { reservation, token, code } = room;
  const { roomId } = reservation;
  assert.ok(await confirmSeat(store, reservation));
  const other = await guest(db);
  const old = await reserveSeat(store, other, roomId, { token }, now);
  assert.ok(old && (await releaseSeat(store, old)));
  const next = await reserveSeat(store, other, roomId, { code }, now);
  assert.ok(next);
  assert.notEqual(next.reservationId, old.reservationId);
  for (const stale of [
    old,
    { ...next, roomId: "another" },
    { ...next, playerId: reservation.playerId },
    { ...next, seat: "A" as const },
  ]) {
    assert.equal(await confirmSeat(store, stale), false);
    assert.equal(await releaseSeat(store, stale), false);
  }
  assert.deepEqual(await currentSeat(store, other.playerId), next);
  assert.ok(await confirmSeat(store, next));
  assert.ok(await releaseSeat(store, reservation));
  assert.deepEqual(await currentSeat(store, other.playerId), { ...next, confirmed: true });
  assert.ok(await releaseSeat(store, next));
  assert.equal(await previewRoom(store, { code }, now), null);
  assert.equal(await reserveSeat(store, other, roomId, { token }, now), null);
});

test("T10 上端の余りを捨て、使用中のコードを再抽選し、再割当後も旧URL・確認済み旧卓への参加は拒否する", async (t) => {
  using db = setup();
  const store = sqlite(db);
  const host = await guest(db);
  const other = await guest(db);
  const visitor = await guest(db);
  const random = crypto.getRandomValues.bind(crypto);
  const samples = [4_294_000_000, 7, 7, 4_293_999_999, 7];
  t.mock.method(crypto, "getRandomValues", (buffer: Uint32Array | Uint8Array) => {
    if (buffer instanceof Uint8Array) return random(buffer);
    const sample = samples.shift();
    assert.ok(sample !== undefined);
    return buffer.fill(sample);
  });
  const old = await createRoom(store, host, now);
  const second = await createRoom(store, other, now);
  assert.ok(old && second);
  assert.equal(old.code, "000007");
  assert.equal(second.code, "999999");
  assert.ok(await confirmSeat(store, old.reservation));
  const invite = { code: old.code };
  const preview = await previewRoom(store, invite, now);
  assert.ok(preview && (await releaseSeat(store, old.reservation)));
  const next = await createRoom(store, host, now);
  assert.ok(next && (await confirmSeat(store, next.reservation)));
  assert.equal(next.code, old.code);
  assert.notEqual(next.reservation.roomId, preview.roomId);
  assert.equal((await previewRoom(store, invite, now))?.roomId, next.reservation.roomId);
  for (const invalid of [
    { token: old.token },
    { token: old.token, code: old.code },
    { token: next.token, code: old.code },
    { code: "7" },
    { code: "000007 " },
  ]) {
    assert.equal(await previewRoom(store, invalid, now), null);
    assert.equal(await reserveSeat(store, visitor, next.reservation.roomId, invalid, now), null);
  }
  assert.equal(await reserveSeat(store, visitor, preview.roomId, invite, now), null);
  assert.ok(await reserveSeat(store, visitor, next.reservation.roomId, invite, now));
});

test("T13 認証後にセッションが失効・世代交代していれば作成も参加もできない", async () => {
  using db = setup();
  const store = sqlite(db);
  const room = await createRoom(store, await guest(db), now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  const { roomId } = room.reservation;
  for (const revoke of [
    `UPDATE sessions SET expires_at = ${now} WHERE player_id = ?`,
    "UPDATE players SET session_generation = 2 WHERE player_id = ?",
    "UPDATE sessions SET generation = 2 WHERE player_id = ?",
    "DELETE FROM sessions WHERE player_id = ?",
  ]) {
    const stale = await guest(db);
    db.prepare(revoke).run(stale.playerId);
    assert.equal(await createRoom(store, stale, now), null);
    assert.equal(await reserveSeat(store, stale, roomId, { code: room.code }, now), null);
    assert.equal(await currentSeat(store, stale.playerId), null);
  }
  const valid = await guest(db);
  const stranger = await guest(db);
  for (const stale of [
    { ...valid, generation: 2 },
    { ...valid, sessionId: stranger.sessionId },
  ]) {
    assert.equal(await createRoom(store, stale, now), null);
    assert.equal(await reserveSeat(store, stale, roomId, { token: room.token }, now), null);
  }
});

test("T10・T13 名前変更と部屋作成は両順で競合し、未確定・確定済みの予約が名前を保護する", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "rename-create-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using otherDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(otherDb);
  const issued = await createGuest(left, "旧名", now);
  assert.ok(issued);

  assert.equal(await renameGuest(left, issued.guest, "変更後", now), "renamed");
  assert.ok((await createRoom(right, issued.guest, now)) === null);
  assert.equal(await currentSeat(right, issued.guest.playerId), null);
  const current = await authenticateGuest(right, issued.cookie.split(";")[0], now);
  assert.ok(current);
  const room = await createRoom(right, current, now);
  assert.ok(room);
  assert.equal(await renameGuest(left, current, "さらに変更", now), "conflict");
  assert.equal(await renameGuest(left, current, current.nickname, now), "conflict");
  assert.equal(
    await renameGuest(left, current, "さらに変更", room.reservation.expiresAt + 1),
    "conflict",
  );
  assert.deepEqual(await currentSeat(left, current.playerId), room.reservation);
  assert.ok(await confirmSeat(right, room.reservation));
  assert.equal(await renameGuest(left, current, "さらに変更", now), "conflict");
  assert.equal((await previewRoom(left, { code: room.code }, now))?.nickname, current.nickname);
  assert.ok(await releaseSeat(right, room.reservation));
  assert.equal(await renameGuest(left, current, "さらに変更", now), "renamed");
});

test("T10・T13 名前変更と参加予約は両順で競合し、古い名前では着席しない", async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "rename-join-"));
  const path = join(dir.path, "accounts.sqlite");
  using db = setup(path);
  using otherDb = new DatabaseSync(path);
  const left = sqlite(db);
  const right = sqlite(otherDb);
  const room = await createRoom(left, await guest(db), now);
  assert.ok(room && (await confirmSeat(left, room.reservation)));
  const issued = await createGuest(left, "旧名", now);
  assert.ok(issued);
  const invite = { code: room.code };

  assert.equal(await renameGuest(left, issued.guest, "変更後", now), "renamed");
  assert.equal(await reserveSeat(right, issued.guest, room.reservation.roomId, invite, now), null);
  assert.equal(await currentSeat(right, issued.guest.playerId), null);
  const current = await authenticateGuest(right, issued.cookie.split(";")[0], now);
  assert.ok(current);
  const seat = await reserveSeat(right, current, room.reservation.roomId, invite, now);
  assert.ok(seat);
  assert.equal(await renameGuest(left, current, "さらに変更", now), "conflict");
  assert.equal(await renameGuest(left, current, current.nickname, now), "conflict");
  assert.equal(await renameGuest(left, current, "さらに変更", seat.expiresAt + 1), "conflict");
  assert.deepEqual(await currentSeat(left, current.playerId), seat);
  assert.ok(await confirmSeat(right, seat));
  assert.equal(await renameGuest(left, current, "さらに変更", now), "conflict");
  assert.deepEqual(await authenticateGuest(left, issued.cookie.split(";")[0], now), current);
  assert.ok(await releaseSeat(right, seat));
  assert.equal(await renameGuest(left, current, "さらに変更", now), "renamed");
});

test("T22 書き込み後に応答を失っても本人から予約を照合し、同じ予約の確定を再送できる", async () => {
  using db = setup();
  const store = sqlite(db);
  const lost = sqlite(db, true);
  const host = await guest(db);
  await assert.rejects(createRoom(lost, host, now, "half"), /reply lost/);
  const pending = await currentSeat(store, host.playerId);
  assert.ok(pending && !pending.confirmed);
  assert.equal(pending.mode, "half");
  assert.equal(await createRoom(store, host, now), null);
  await assert.rejects(confirmSeat(lost, pending), /reply lost/);
  assert.deepEqual(await currentSeat(store, host.playerId), { ...pending, confirmed: true });
  assert.ok(await confirmSeat(store, pending));
  await assert.rejects(releaseSeat(lost, pending), /reply lost/);
  assert.equal(await currentSeat(store, host.playerId), null);
  const next = await createRoom(store, host, now);
  assert.ok(next);
  assert.equal(await releaseSeat(store, pending), false);
  assert.deepEqual(await currentSeat(store, host.playerId), next.reservation);
});

test("T22 保存・照合の障害を競合と区別し、失敗した書き込みは席も招待も残さない", async () => {
  using db = setup();
  const store = sqlite(db);
  const host = await guest(db);
  const other = await guest(db);
  const fail = `CREATE TRIGGER fail AFTER INSERT ON seat_reservations
                BEGIN SELECT RAISE(ABORT, 'write failed'); END`;
  db.exec(fail);
  await assert.rejects(createRoom(store, host, now), /write failed/);
  assert.equal(await currentSeat(store, host.playerId), null);
  db.exec("DROP TRIGGER fail");
  const room = await createRoom(store, host, now);
  assert.ok(room && (await confirmSeat(store, room.reservation)));
  db.exec(fail);
  const invite = { token: room.token };
  await assert.rejects(
    reserveSeat(store, other, room.reservation.roomId, invite, now),
    /write failed/,
  );
  assert.equal(await currentSeat(store, other.playerId), null);
  assert.ok(await previewRoom(store, invite, now));
  db.exec("DROP TABLE seat_reservations");
  await assert.rejects(currentSeat(store, host.playerId), /no such table/);
  await assert.rejects(previewRoom(store, invite, now), /no such table/);
});
