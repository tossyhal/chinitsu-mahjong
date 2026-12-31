import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adjudicate,
  createClock,
  markSettled,
  mayAdmitResume,
  nextDeadline,
  shouldMarkFailedResume,
  type Clock,
  type ClockEvent,
  type Seat,
} from "./deadlines.ts";

const initial = createClock("match", { A: 1, B: 1 });
const receipt = { handId: "hand", receiptId: 1, version: 7 };
const response = {
  type: "offer",
  matchId: "match",
  ...receipt,
  phase: "response",
  seat: "A",
} as const;
const confirm = {
  type: "confirm",
  matchId: "match",
  ...receipt,
  seat: "A",
  generation: 1,
} as const;

test("T09 応答27秒で本人だけ残り33秒。摸牌後は53秒、基本時間を貯蓄せず再局で回復", () => {
  const opened = adjudicate(initial, 0, response).clock;
  assert.equal(opened.decision?.deadline, 60_000);
  const answered = adjudicate(opened, 27_000, confirm).clock;
  assert.deepEqual(answered.reserveMs, { A: 33_000, B: 40_000 });
  const discard = adjudicate(answered, 30_000, {
    ...response,
    receiptId: 2,
    phase: "discard",
  }).clock;
  assert.equal(discard.decision?.deadline, 83_000);
  const early = adjudicate(discard, 30_001, { ...confirm, receiptId: 2 }).clock;
  assert.deepEqual(early.reserveMs, answered.reserveMs);
  const next = adjudicate(early, 31_000, { ...response, handId: "replay", receiptId: 3 }).clock;
  assert.equal(next.decision?.deadline, 91_000);
  assert.deepEqual(next.reserveMs, initial.reserveMs);
});

const alarm = { type: "alarm" } as const;

function connection(type: "disconnect" | "reconnect" | "surrender", seat: Seat, generation = 1) {
  return { type, matchId: "match", seat, generation };
}

function send(clock: Clock, at: number, event: ClockEvent = alarm) {
  return adjudicate(JSON.parse(JSON.stringify(clock)), at, event);
}

function timeout(clock: Clock, at: number, event: ClockEvent = alarm) {
  const step = send(clock, at, event);
  assert.equal(step.kind, "timeout");
  return step;
}

const exhausted = { ...initial, handId: receipt.handId, reserveMs: { A: 0, B: 40_000 } };
const missingA = send(initial, 0, connection("disconnect", "A")).clock;
const reconnectA = connection("reconnect", "A");
const disconnectB = connection("disconnect", "B");
const reconnectB = connection("reconnect", "B");
const lostA = { kind: "disconnect", loser: "A", at: 60_000 };
const invalid = { kind: "invalid", reason: "bothMissing" };

test("T09 未確定の判断は一度だけ自動操作へ渡す。接続中の無操作で敗北・無効にしない", () => {
  for (const phase of ["response", "discard", "afterCall", "robKan", "lastDiscard"] as const) {
    const active = send(initial, 0, { ...response, phase }).clock;
    const late = timeout(active, 100_000, confirm);
    assert.deepEqual(late, timeout(active, 100_000));
    assert.equal(late.expired.phase, phase);
    assert.deepEqual(late.expired.pending, ["A"]);
    assert.equal(late.expired.deadline, 60_000);
    assert.equal(late.clock.result, null);
    assert.deepEqual(late.clock.reserveMs, { A: 0, B: 40_000 });
    for (const event of [alarm, confirm, response]) {
      assert.deepEqual(send(late.clock, 100_000, event), { kind: "ignored", clock: late.clock });
    }
  }
});

test("T09 流局申告は共通の10秒・席ごとに一度。考慮時間を消費しない", () => {
  const open = send(exhausted, 0, { ...response, phase: "declaration", pending: ["A", "B"] }).clock;
  const first = send(open, 1_000, confirm).clock;
  assert.deepEqual(first.decision, { ...open.decision, pending: ["B"] });
  assert.equal(send(first, 2_000, confirm).kind, "ignored");
  const second = { ...confirm, seat: "B" } as const;
  assert.equal(send(first, 9_999, second).clock.decision, null);
  for (const at of [10_000, 10_001]) {
    const late = timeout(first, at, second);
    assert.deepEqual(late.expired.pending, ["B"]);
    assert.deepEqual(late.clock.reserveMs, exhausted.reserveMs);
  }
});

test("T09/T16 局間の引き分け承認は期限直前まで。20秒ちょうどから自動進行", () => {
  const interval = send(exhausted, 0, { ...response, phase: "interval" }).clock;
  const approveDraw = confirm;
  const early = send(interval, 19_999, approveDraw);
  assert.equal(early.kind, "accepted");
  const agreed = markSettled(early.clock, 19_999);
  assert.deepEqual(send(agreed, 20_000).clock.result, { kind: "settled", at: 19_999 });
  for (const at of [20_000, 20_001]) {
    const late = timeout(interval, at, approveDraw);
    assert.equal(late.expired.phase, "interval");
    assert.equal(send(late.clock, at, approveDraw).kind, "ignored");
    assert.deepEqual(late.clock.reserveMs, exhausted.reserveMs);
  }
});

test("T16 20秒期限を50秒で処理しても応答だけが失効。打牌は提示から70秒まで、切断は60秒のまま", () => {
  const open = send(exhausted, 0, response).clock;
  const offline = send(open, 0, disconnectB).clock;
  const automatic = timeout(offline, 50_000);
  assert.equal(automatic.expired.phase, "response");
  assert.equal(automatic.expired.deadline, 20_000);
  assert.equal(automatic.clock.decision, null);
  const after = send(automatic.clock, 50_000).clock;
  const discard = send(after, 50_000, { ...response, phase: "discard", receiptId: 2 }).clock;
  assert.equal(discard.decision?.openedAt, 50_000);
  assert.equal(discard.decision?.deadline, 70_000);
  assert.equal(send(discard, 50_000).kind, "ignored");
  assert.equal(nextDeadline(discard)?.at, 60_000);
  assert.deepEqual(send(discard, 80_000).clock.result, {
    kind: "disconnect",
    loser: "B",
    at: 60_000,
  });
});

test("T16 開始以上・期限未満を入口で確定し、保存後の時刻で覆さない", () => {
  const active = send(exhausted, 0, response).clock;
  assert.equal(send(active, -1, confirm).kind, "ignored");
  assert.equal(send(active, 0, confirm).kind, "accepted");
  const timely = send(active, 19_999, confirm);
  assert.equal(timely.kind, "accepted");
  assert.deepEqual(send(timely.clock, 21_000), { kind: "ignored", clock: timely.clock });
  for (const at of [20_000, 20_001]) {
    const late = timeout(active, at, confirm);
    assert.equal(send(late.clock, at, confirm).kind, "ignored");
  }
});

test("T11/T22 相手の現世代の接続が確認できないときは片側の期限で敗北を付けない", () => {
  const missing = { ...disconnectB, type: "missingSocket" } as const;
  const before = send(missingA, 59_999, missing).clock;
  assert.equal(before.connections.B.disconnectedAt, 59_999);
  assert.deepEqual(nextDeadline(before), { ...invalid, at: 69_999 });
  for (const at of [60_000, 60_001]) {
    assert.deepEqual(send(missingA, at, missing).clock.result, {
      kind: "invalid",
      reason: "serviceFailure",
      at: 60_000,
    });
    assert.deepEqual(send(missingA, at, disconnectB).clock.result, lostA);
    assert.deepEqual(send(missingA, at, { ...missing, generation: 0 }).clock.result, lostA);
    assert.deepEqual(send(missingA, at, { ...missing, seat: "A" }).clock.result, lostA);
  }
});

test("beta resume admission uses the active disconnect deadline and generation", () => {
  for (const seat of ["A", "B"] as const) {
    const peer = seat === "A" ? "B" : "A";
    const one = send(initial, 100, connection("disconnect", seat)).clock;
    assert.equal(mayAdmitResume(one, 99, seat, 1), false);
    assert.equal(mayAdmitResume(one, 60_099, seat, 1), true);
    assert.equal(mayAdmitResume(one, 60_100, seat, 1), false);
    assert.equal(mayAdmitResume(one, 60_101, seat, 1), false);
    assert.equal(mayAdmitResume(one, 1_000, seat, 0), false);
    const both = send(one, 58_900, connection("disconnect", peer)).clock;
    assert.equal(mayAdmitResume(both, 60_100, seat, 1), true);
    assert.equal(mayAdmitResume(both, 68_899, seat, 1), true);
    assert.equal(mayAdmitResume(both, 68_900, seat, 1), false);
    assert.equal(mayAdmitResume(markSettled(both, 59_000), 59_001, seat, 1), false);
  }
});

test("a resume whose new socket never appears is distinct from a later close", () => {
  const reconnected = send(missingA, 100, { ...reconnectA, resumePending: true }).clock;
  assert.deepEqual(reconnected.connections.A, {
    generation: 2,
    disconnectedAt: null,
    resumePending: true,
  });
  const missing = send(reconnected, 200, {
    ...connection("disconnect", "A", 2),
    type: "missingSocket",
  }).clock;
  assert.deepEqual(missing.connections.A, {
    generation: 2,
    disconnectedAt: 200,
    failedResume: true,
  });
  assert.deepEqual(send(missing, 60_200).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_200,
  });
  const failedClose = send(reconnected, 200, connection("disconnect", "A", 2)).clock;
  assert.deepEqual(failedClose.connections.A, missing.connections.A);
  assert.deepEqual(send(failedClose, 60_200).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_200,
  });
  const confirmed = {
    ...reconnected,
    connections: { ...reconnected.connections, A: { generation: 2, disconnectedAt: null } },
  };
  const closed = send(confirmed, 200, connection("disconnect", "A", 2)).clock;
  assert.deepEqual(closed.connections.A, { generation: 2, disconnectedAt: 200 });
  assert.deepEqual(send(closed, 60_200).clock.result, {
    kind: "disconnect",
    loser: "A",
    at: 60_200,
  });
});

test("an unconfirmed both-missing resume retains the original absence in its new generation", () => {
  for (const seat of ["A", "B"] as const) {
    const peer = seat === "A" ? "B" : "A";
    const one = send(initial, 100, connection("disconnect", seat)).clock;
    const both = send(one, 200, connection("disconnect", peer)).clock;
    const resumed = send(both, 10_199, {
      ...connection("reconnect", seat),
      resumePending: true,
    }).clock;
    assert.deepEqual(resumed.connections[seat], {
      generation: 2,
      disconnectedAt: null,
      resumePending: { disconnectedAt: 100 },
    });
    assert.equal(resumed.connections[peer].disconnectedAt, 200);
  }
});

test("an unconfirmed peer close at a due deadline cannot establish a disconnect loss", () => {
  const absent = send(initial, 100, connection("disconnect", "A")).clock;
  const both = send(absent, 55_100, connection("disconnect", "B")).clock;
  const resumed = send(both, 59_000, {
    ...connection("reconnect", "B"),
    resumePending: true,
  }).clock;
  assert.deepEqual(send(resumed, 60_100, connection("disconnect", "B", 2)).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
});

test("failed resume before presentation remains a service failure after recovery", () => {
  const before = send(initial, 100, connection("disconnect", "A")).clock;
  const saved = before;
  assert.equal(before.decision, null);
  const failed: Clock = shouldMarkFailedResume(saved, before, 1_000, "A", 1)
    ? {
        ...saved,
        connections: { ...saved.connections, A: { ...saved.connections.A, failedResume: true } },
      }
    : saved;
  const recovered = send(failed, 20_100, response).clock;
  assert.equal(recovered.decision?.openedAt, 20_100);
  assert.deepEqual(send(recovered, 60_100).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
});

test("failed resume is marked only before the disconnect deadline, with or without a decision", () => {
  for (const seat of ["A", "B"] as const) {
    const disconnected = send(initial, 100, connection("disconnect", seat)).clock;
    const presented = send(disconnected, 200, response).clock;
    for (const clock of [disconnected, presented]) {
      const unchanged = structuredClone(clock);
      for (const at of [1_000, 60_099]) {
        assert.equal(shouldMarkFailedResume(clock, clock, at, seat, 1), true);
      }
      for (const at of [99, 60_100, 60_101]) {
        assert.equal(shouldMarkFailedResume(clock, clock, at, seat, 1), false);
      }
      assert.deepEqual(clock, unchanged);
    }
  }
});

test("failed resume rejects a different match, generation, disconnect or settled state", () => {
  const before = send(initial, 100, connection("disconnect", "A")).clock;
  const savedWith = (change: Partial<Clock["connections"]["A"]>): Clock => ({
    ...before,
    connections: { ...before.connections, A: { ...before.connections.A, ...change } },
  });
  const cases: { name: string; saved: Clock | null; original: Clock; generation: number }[] = [
    { name: "no saved state", saved: null, original: before, generation: 1 },
    {
      name: "another match",
      saved: { ...before, matchId: "other" },
      original: before,
      generation: 1,
    },
    { name: "stale request", saved: before, original: before, generation: 0 },
    {
      name: "new saved generation",
      saved: savedWith({ generation: 2 }),
      original: before,
      generation: 1,
    },
    {
      name: "different disconnect",
      saved: savedWith({ disconnectedAt: 101 }),
      original: before,
      generation: 1,
    },
    {
      name: "saved resume",
      saved: savedWith({ disconnectedAt: null }),
      original: before,
      generation: 1,
    },
    { name: "originally connected", saved: initial, original: initial, generation: 1 },
    { name: "saved result", saved: markSettled(before, 200), original: before, generation: 1 },
    { name: "original result", saved: before, original: markSettled(before, 200), generation: 1 },
  ];
  for (const { name, saved, original, generation } of cases) {
    assert.equal(shouldMarkFailedResume(saved, original, 1_000, "A", generation), false, name);
  }
});

test("failed resume leaves both-missing priority and original disconnect times intact", () => {
  const disconnected = send(initial, 100, connection("disconnect", "A")).clock;
  const both = send(disconnected, 55_100, disconnectB).clock;
  assert.equal(shouldMarkFailedResume(both, both, 65_099, "A", 1), true);
  assert.equal(shouldMarkFailedResume(both, both, 65_100, "A", 1), false);
  const flagged: Clock = {
    ...both,
    connections: { ...both.connections, A: { ...both.connections.A, failedResume: true } },
  };
  assert.deepEqual(nextDeadline(flagged), { ...invalid, at: 65_100 });
  assert.deepEqual(send(flagged, 65_100).clock.result, { ...invalid, at: 65_100 });
  const otherBack = send(flagged, 60_099, reconnectB).clock;
  assert.deepEqual(nextDeadline(otherBack), {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
  const back = send(flagged, 65_099, reconnectA).clock;
  assert.deepEqual(back.connections.A, { generation: 2, disconnectedAt: null });
  assert.deepEqual(nextDeadline(back), { kind: "disconnect", loser: "B", at: 115_100 });
});

test("a failed resume changes only the affected disconnect loss into service failure", () => {
  const flagged: Clock = {
    ...missingA,
    connections: { ...missingA.connections, A: { ...missingA.connections.A, failedResume: true } },
  };
  const serviceFailure = { kind: "invalid", reason: "serviceFailure", at: 60_000 };
  assert.deepEqual(nextDeadline(missingA), lostA);
  assert.deepEqual(nextDeadline(flagged), serviceFailure);
  assert.equal(send(flagged, 59_999).clock.result, null);
  for (const at of [60_000, 60_001]) {
    assert.deepEqual(send(flagged, at).clock.result, serviceFailure);
    assert.deepEqual(send(flagged, at, reconnectA).clock.result, serviceFailure);
  }
  assert.deepEqual(send(flagged, 59_999, { ...reconnectA, generation: 0 }).clock, flagged);
  const back = send(flagged, 59_999, reconnectA).clock;
  assert.deepEqual(back.connections.A, { generation: 2, disconnectedAt: null });
  const again = send(back, 60_001, connection("disconnect", "A", 2)).clock;
  assert.deepEqual(nextDeadline(again), { kind: "disconnect", loser: "A", at: 120_001 });
});

test("failed resume preserves both-missing, decision, surrender and settled precedence", () => {
  const flagged: Clock = {
    ...missingA,
    connections: { ...missingA.connections, A: { ...missingA.connections.A, failedResume: true } },
  };
  const both = send(flagged, 55_000, disconnectB).clock;
  assert.deepEqual(nextDeadline(both), { ...invalid, at: 65_000 });
  assert.deepEqual(send(both, 65_000).clock.result, { ...invalid, at: 65_000 });
  assert.deepEqual(send(both, 62_000, reconnectB).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 62_000,
  });
  const earlyBack = send(both, 59_999, reconnectB).clock;
  assert.deepEqual(send(earlyBack, 60_000).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_000,
  });
  const active = send(
    { ...flagged, handId: receipt.handId, reserveMs: { A: 0, B: 40_000 } },
    0,
    response,
  ).clock;
  const earlier = timeout(active, 60_000);
  assert.equal(earlier.expired.deadline, 20_000);
  assert.deepEqual(send(earlier.clock, 60_000).clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_000,
  });
  assert.deepEqual(send(flagged, 59_999, connection("surrender", "B")).clock.result, {
    kind: "surrender",
    loser: "B",
    at: 59_999,
  });
  const settled = markSettled(flagged, 1_000);
  assert.deepEqual(send(settled, 60_000).clock, settled);
});

test("T11 59秒・59.999秒なら復帰。重複切断・旧世代通知では元の60秒期限を変えない", () => {
  const open = send(missingA, 1_000, response).clock;
  const duplicate = send(open, 2_000, connection("disconnect", "A"));
  assert.deepEqual(duplicate, { kind: "ignored", clock: open });
  assert.equal(send(open, 2_000, confirm).kind, "ignored");
  assert.equal(send(open, 2_000, connection("surrender", "A")).kind, "ignored");
  for (const at of [59_000, 59_999]) {
    const back = send(open, at, reconnectA).clock;
    assert.deepEqual(back.decision, open.decision);
    assert.equal(nextDeadline(back)?.at, 61_000);
    assert.deepEqual(send(back, 60_000, connection("disconnect", "A")).clock, back);
  }
  for (const at of [60_000, 60_001]) {
    assert.deepEqual(send(open, at, reconnectA).clock.result, lostA);
    assert.deepEqual(send(open, at, disconnectB).clock.result, lostA);
  }
  const lastMoment = send(open, 59_999, disconnectB).clock;
  const first = timeout(lastMoment, 69_999);
  assert.equal(first.expired.deadline, 61_000);
  assert.deepEqual(send(first.clock, 69_999).clock.result, { ...invalid, at: 69_999 });
});

test("T17 同じ局面で引き継ぎ。旧世代の誤宣言・降参・切断・自動復帰は棄却", () => {
  const active = send(initial, 0, response).clock;
  const mobile = send(active, 1_000, reconnectA).clock;
  assert.deepEqual(mobile.decision, active.decision);
  assert.deepEqual(mobile.connections.A, { generation: 2, disconnectedAt: null });
  assert.deepEqual(mobile.connections.B, initial.connections.B);
  for (const event of [
    confirm,
    connection("surrender", "A"),
    connection("disconnect", "A"),
    reconnectA,
  ]) {
    assert.deepEqual(send(mobile, 2_000, event), { kind: "ignored", clock: mobile });
  }
  const current = { ...confirm, generation: 2 };
  assert.equal(send(mobile, 3_000, { ...confirm, seat: "B" }).kind, "ignored");
  for (const wrong of [{ version: 6 }, { receiptId: 0 }, { handId: "old" }, { matchId: "old" }]) {
    assert.equal(send(mobile, 3_000, { ...current, ...wrong }).kind, "ignored");
  }
  const accepted = send(mobile, 3_000, current);
  assert.equal(accepted.kind, "accepted");
  assert.equal(send(accepted.clock, 3_000, current).kind, "ignored");
  assert.equal(send(accepted.clock, 3_000, connection("reconnect", "A", 2)).clock.decision, null);
  const replay = send(accepted.clock, 4_000, { ...response, handId: "replay", receiptId: 2 }).clock;
  assert.equal(send(replay, 5_000, current).kind, "ignored");
  const fresh = createClock("rematch", { A: 2, B: 1 });
  const rematch = send(fresh, 5_000, { ...response, matchId: "rematch" }).clock;
  assert.equal(send(rematch, 5_000, current).kind, "ignored");
  assert.deepEqual(timeout(mobile, 60_000, confirm), timeout(mobile, 60_000));
});

test("T23 同時切断と時差切断。アラームが遅れても連続10秒の期限は不変", () => {
  for (const at of [0, 20_000]) {
    const both = send(missingA, at, disconnectB).clock;
    const deadline = at + 10_000;
    assert.equal(nextDeadline(both)?.at, deadline);
    assert.deepEqual(send(both, deadline - 1, disconnectB).clock, both);
    const back = send(both, deadline - 1, reconnectB).clock;
    assert.equal(back.result, null);
    assert.deepEqual(nextDeadline(back), lostA);
    for (const time of [deadline, deadline + 1, 100_000]) {
      assert.deepEqual(send(both, time, reconnectB).clock.result, { ...invalid, at: deadline });
      assert.deepEqual(send(both, time).clock.result, { ...invalid, at: deadline });
    }
  }
});

test("T23 A復帰25秒、再切断27秒なら旧30秒アラームは無効。37秒で無効試合", () => {
  const both = send(missingA, 20_000, disconnectB).clock;
  const back = send(both, 25_000, reconnectA).clock;
  const again = send(back, 27_000, connection("disconnect", "A", 2)).clock;
  assert.deepEqual(send(again, 30_000), { kind: "ignored", clock: again });
  assert.deepEqual(send(again, 37_000).clock.result, { ...invalid, at: 37_000 });
});

test("T23 双方不在中は60秒を保留し、復帰席によって元の個人期限を再判定", () => {
  const both = send(missingA, 55_000, disconnectB).clock;
  assert.equal(send(both, 60_000).clock.result, null);
  assert.deepEqual(send(both, 65_000).clock.result, { ...invalid, at: 65_000 });
  assert.deepEqual(nextDeadline(send(both, 59_999, reconnectB).clock), lostA);
  for (const at of [60_000, 60_001, 62_000]) {
    assert.deepEqual(send(both, at, reconnectB).clock.result, { ...lostA, at });
  }
  const aBack = send(both, 62_000, reconnectA).clock;
  assert.equal(aBack.result, null);
  assert.deepEqual(send(aBack, 115_000).clock.result, {
    kind: "disconnect",
    loser: "B",
    at: 115_000,
  });
});

test("T11/T16/T23 前後1msは時刻順、同時は切断先行。早い自動操作での終局を再確認", () => {
  for (const delta of [-1, 0, 1]) {
    const hand = send(initial, 0, response).clock;
    const single =
      delta < 0
        ? send(missingA, 1, response).clock
        : send(hand, delta, connection("disconnect", "A")).clock;
    const turn = send(exhausted, 0, response).clock;
    const one = send(turn, 0, connection("disconnect", "A")).clock;
    const both = send(one, 10_000 + delta, disconnectB).clock;
    if (delta > 0) {
      const first = timeout(single, 60_001, reconnectA);
      assert.equal(first.expired.deadline, 60_000);
      assert.deepEqual(send(first.clock, 60_001, reconnectA).clock.result, {
        ...lostA,
        at: 60_001,
      });
    } else {
      assert.deepEqual(send(single, 60_001).clock.result, lostA);
    }
    if (delta <= 0) {
      assert.deepEqual(send(both, 70_000).clock.result, { ...invalid, at: 20_000 + delta });
    } else {
      const earlier = timeout(both, 70_000);
      const settled = markSettled(earlier.clock, earlier.expired.deadline);
      assert.deepEqual(send(settled, 70_000).clock, settled);
      assert.deepEqual(send(earlier.clock, 70_000).clock.result, { ...invalid, at: 20_001 });
    }
  }
});

test("T23 局間にも切断期限が進む。同時刻の外部入力は受付順、終了後は変更なし", () => {
  const interval = send(missingA, 0, { ...response, phase: "interval" }).clock;
  const both = send(interval, 10_000, disconnectB).clock;
  const ended = send(both, 20_000, reconnectA).clock;
  assert.deepEqual(ended.result, { ...invalid, at: 20_000 });
  assert.deepEqual(markSettled(ended, 21_000), ended);
  const surrender = connection("surrender", "B");
  const conceded = send(interval, 10_000, surrender).clock;
  assert.deepEqual(conceded.result, { kind: "surrender", loser: "B", at: 10_000 });
  assert.deepEqual(send(both, 10_000, surrender).clock, both);
  for (const clock of [ended, conceded, markSettled(interval, 9_999)]) {
    assert.equal(nextDeadline(clock), null);
    for (const event of [disconnectB, surrender, reconnectA, response, alarm]) {
      assert.deepEqual(send(clock, 100_000, event), { kind: "ignored", clock });
    }
  }
});
