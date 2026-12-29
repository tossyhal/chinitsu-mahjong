import assert from "node:assert/strict";
import test from "node:test";
import { socketIntent, acceptsMessage, isCurrent, type Attachment } from "./transport.ts";

const sessionId = crypto.randomUUID();
const roomId = crypto.randomUUID();
const member = { playerId: "player", reservationId: "reservation" };
const attachment: Attachment = {
  ...member,
  sessionId,
  sessionGeneration: 1,
  expiresAt: 1000,
  seat: "A",
  generation: 2,
  windowAt: 100,
  count: 0,
};

test("T12/T17 接続要求はタブのセッション・対象卓と前世代だけを渡し、席の自己申告を受けない", () => {
  const prefix = `chinitsu-v1, s.${sessionId}, r.${roomId}`;
  const fresh = socketIntent(`${prefix}, open`);
  assert.deepEqual(fresh, { roomId, sessionId, previous: null });
  assert.deepEqual(socketIntent(`${prefix}, first`), { roomId, sessionId, previous: 0 });
  assert.deepEqual(socketIntent(`${prefix}, g.2`), { roomId, sessionId, previous: 2 });
  for (const value of [
    null,
    prefix,
    `${prefix}, seat.A`,
    `${prefix}, g.0`,
    `${prefix}, g.1.2`,
    `${prefix}, g.9007199254740992`,
    `${prefix}, open, extra`,
    `chinitsu-v1, s.secret, r.${roomId}, open`,
  ]) {
    assert.equal(socketIntent(value), null);
  }
});

test("T17 予約や世代の違い、失効時刻以降の接続には表示も操作も許可しない", () => {
  assert.ok(isCurrent(attachment, member, 2, 999));
  assert.ok(!isCurrent(attachment, member, 2, 1000));
  assert.ok(!isCurrent(attachment, member, 3, 999));
  const rotated = { ...member, sessionGeneration: 2 };
  assert.ok(!isCurrent(attachment, rotated, 2, 999));
  assert.ok(isCurrent({ ...attachment, sessionGeneration: 2 }, rotated, 2, 999));
  assert.ok(!isCurrent(attachment, null, 2, 999));
  assert.ok(!isCurrent(attachment, { ...member, playerId: "other" }, 2, 999));
  assert.ok(!isCurrent(attachment, { ...member, reservationId: "other" }, 2, 999));
});

test("文字列の実バイト数と接続ごとの連続受信を制限し、休眠復帰でもカウンターを維持", () => {
  const active = structuredClone(attachment);
  assert.ok(!acceptsMessage(active, new ArrayBuffer(1), 100));
  assert.ok(!acceptsMessage(active, "索".repeat(1500), 100));
  assert.ok(acceptsMessage(active, "{}", 100));
  for (let i = 0; i < 13; i++) assert.ok(acceptsMessage(active, "{}", 100));
  const resumed = structuredClone(active);
  assert.ok(!acceptsMessage(resumed, "{}", 1099));
  assert.ok(acceptsMessage(resumed, "{}", 1100));
});
