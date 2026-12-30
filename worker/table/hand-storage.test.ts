import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { RoundState } from "../../engine-wasm/src/bridge.ts";
import { adjudicate, createClock } from "./deadlines.ts";
import { resumeHand } from "./hand-recovery.ts";
import { createHandStorage } from "./hand-storage.ts";
import { createHandFlow, type Hand } from "./hand.ts";

const opening = {
  handId: "hand",
  points: [100_000, 100_000],
  deposits: 0,
  honba: 0,
  dealer: "A",
} as const;
const player = { concealed: [], drawn: 0, river: [], melds: [], riichi: null };
const engine = {
  finalize(): never {
    throw new Error("Unexpected settlement");
  },
  run(): RoundState {
    return {
      status: "ongoing",
      inventory_valid: true,
      phase: { kind: "discard", seat: 0, forbidden: Array(9).fill(false) },
      players: [player, player],
      points: [100_000, 100_000],
      deposits: 0,
      wall_remaining: 9,
    };
  },
};

function table(t: test.TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const state = {
    at: 100,
    alarm: null as number | null,
    scheduled: 0,
    syncs: 0,
    published: 0,
    failure: "",
    saveDelay: 0,
    prepareDelay: 0,
  };
  const now = () => state.at;
  const storage = {
    sql: {
      exec(query: string, ...bindings: (number | string)[]) {
        const statement = db.prepare(query);
        if (statement.columns().length) {
          const rows = statement.all(...bindings);
          return { rowsWritten: 0, toArray: () => rows };
        }
        const { changes } = statement.run(...bindings);
        return { rowsWritten: Number(changes), toArray: () => [] };
      },
    },
    async deleteAll() {
      if (state.failure === "cleanup") throw Error("cleanup");
      db.exec("DROP TABLE IF EXISTS current_hand");
      state.alarm = null;
      if (state.failure === "response") throw Error("response");
    },
    async getAlarm() {
      return state.alarm;
    },
    async setAlarm(at: number) {
      state.alarm = at;
      state.scheduled++;
      if (state.failure === "alarm") throw new Error("alarm");
    },
    async transaction<T>(run: () => Promise<T>) {
      const previous = state.alarm;
      db.exec("BEGIN");
      try {
        const result = await run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        state.alarm = previous;
        db.exec("ROLLBACK");
        throw error;
      }
    },
    transactionSync<T>(run: () => T) {
      db.exec("BEGIN");
      try {
        const result = run();
        if (state.failure === "open") throw new Error("open");
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    async sync() {
      state.syncs++;
      state.at += state.saveDelay;
      if (state.failure === "sync") throw new Error("sync");
    },
  };
  function restart() {
    const store = createHandStorage(storage, now, async () => {
      state.at += state.prepareDelay;
      if (state.failure === "prepare") throw new Error("prepare");
      return () => {
        if (state.failure === "notify") throw new Error("notify");
        state.published++;
      };
    });
    const flow = createHandFlow(engine, store, now);
    function current(): Hand {
      const hand = store.load();
      assert.ok(hand);
      return hand;
    }
    return { store, flow, current };
  }
  const clock = createClock("match", { A: 1, B: 2 });
  const rowsWritten = () => db.prepare("SELECT total_changes() AS n").get()!.n;
  return { db, clock, state, restart, rowsWritten, ...restart() };
}

function discard(hand: Hand) {
  assert.equal(hand.kind, "playing");
  return {
    matchId: hand.clock.matchId,
    handId: hand.handId,
    version: hand.version,
    operationId: `op-${hand.version}`,
    receiptId: hand.clock.lastReceiptId,
    action: { type: "discard" },
    tileIds: [hand.tileIds[0]],
  };
}

const sender = { seat: "A", generation: 1 } as const;

test("T20/T22 卓の清掃が失敗すれば再試行でき、成功後は再起動や遅着で現局を作らない", async (t) => {
  const { db, clock, flow, state, store, restart, current } = table(t);
  await flow.start(clock, opening);
  const input = { type: "surrender", matchId: clock.matchId, handId: opening.handId, version: 0 };
  assert.equal(await flow.receive(current(), 200, sender, input), "ended");
  state.failure = "cleanup";
  await assert.rejects(store.deleteTableData(), /cleanup/);
  assert.equal(current().clock.result?.kind, "surrender");
  assert.ok(state.alarm);
  state.failure = "response";
  await assert.rejects(store.deleteTableData(), /response/);
  assert.equal(state.alarm, null);
  assert.equal(store.load(), null);
  assert.equal(restart().store.load(), null);
  assert.equal(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE name='current_hand'").get(),
    undefined,
  );
});

test("T16 未提示と受付開始をそれぞれ1行に保存し、早い予約を再利用する", async (t) => {
  const { clock, flow, current, store, state, db, rowsWritten } = table(t);
  assert.equal(store.load(), null);
  await flow.start(clock, opening);
  const first = state.alarm;
  assert.ok(first && first <= current().clock.decision!.deadline);
  for (let i = 1; i < 20; i++) {
    state.at++;
    const hand = current();
    const result = await flow.receive(hand, state.at, sender, discard(hand));
    assert.equal(result, "accepted");
  }
  assert.equal(rowsWritten(), 40);
  assert.equal(db.prepare("SELECT count(*) AS n FROM current_hand").get()!.n, 1);
  assert.equal(state.scheduled, 1);
  assert.equal(state.alarm, first);
  assert.equal(state.published, 20);
  assert.equal(state.syncs, 20);
});

test("T11/T17 復帰時の世代・受付・版・確定済み操作を再読込し、旧世代と再送を区別する", async (t) => {
  const { clock, flow, store, current, restart, state, rowsWritten } = table(t);
  assert.equal(await resumeHand(store, flow), "empty");
  await flow.start(clock, opening);
  const input = discard(current());
  assert.equal(await flow.receive(current(), state.at, sender, input), "accepted");
  const hand = current();
  const step = adjudicate(hand.clock, state.at, {
    type: "reconnect",
    matchId: clock.matchId,
    ...sender,
  });
  await store.save({ ...hand, clock: step.clock });
  const resumed = restart();
  assert.equal(await resumeHand(resumed.store, resumed.flow), "ignored");
  const saved = resumed.current();
  assert.equal(saved.clock.connections.A.generation, 2);
  assert.equal(saved.version, 1);
  assert.equal(saved.accepted[0].operationId, input.operationId);
  assert.deepEqual(saved.clock.decision, hand.clock.decision);
  assert.equal(await resumed.flow.receive(saved, state.at, sender, input), "rejected");
  assert.equal(
    await resumed.flow.receive(saved, state.at, { seat: "A", generation: 2 }, input),
    "duplicate",
  );
  assert.equal(rowsWritten(), 5);
});

test("T16 保存と通知準備を待って起算し、早く発火した Alarm は再予約だけ行う", async (t) => {
  const { clock, flow, current, store, state, rowsWritten } = table(t);
  state.saveDelay = 5_000;
  state.prepareDelay = 3_000;
  await flow.start(clock, opening);
  const decision = current().clock.decision!;
  assert.equal(decision.openedAt, 8_100);
  assert.equal(decision.deadline, 68_100);
  state.at = state.alarm!;
  state.alarm = null;
  assert.equal(await flow.alarm(current(), state.at), "ignored");
  assert.equal(await resumeHand(store, flow), "ignored");
  assert.equal(state.alarm, decision.deadline);
  assert.equal(state.scheduled, 2);
  assert.equal(rowsWritten(), 2);
});

for (const failure of ["sync", "prepare", "open"]) {
  test(`T16/T22 ${failure} 失敗後、未提示のまま再起動して一度だけ受付を開く`, async (t) => {
    const { clock, flow, restart, state } = table(t);
    state.failure = failure;
    await assert.rejects(flow.start(clock, opening), { message: failure });
    assert.equal(state.published, 0);
    assert.ok(state.alarm);
    const resumed = restart();
    assert.equal(resumed.current().clock.decision, null);
    if (failure === "sync") {
      await assert.rejects(resumeHand(resumed.store, resumed.flow), /sync/);
      assert.equal(state.published, 0);
    }
    state.failure = "";
    state.at = state.alarm;
    state.alarm = null;
    assert.equal(await resumeHand(resumed.store, resumed.flow), "opened");
    const decision = resumed.current().clock.decision!;
    assert.equal(decision.openedAt, state.at);
    assert.ok(state.alarm && state.alarm <= decision.deadline);
    state.at++;
    assert.equal(await resumeHand(resumed.store, resumed.flow), "ignored");
    assert.deepEqual(resumed.current().clock.decision, decision);
    assert.equal(state.published, 1);
  });
}

test("T22 受付開始後の送信失敗は開いた判断を巻き戻さない", async (t) => {
  const { clock, flow, restart, state } = table(t);
  state.failure = "notify";
  await assert.rejects(flow.start(clock, opening), /notify/);
  const resumed = restart();
  state.at += 5_000;
  assert.equal(await resumeHand(resumed.store, resumed.flow), "ignored");
  assert.equal(resumed.current().clock.decision!.openedAt, 100);
});

test("T22 SQLite の書き込み失敗では処理済みにせず、同じ操作を再試行できる", async (t) => {
  const { db, clock, flow, current, state, restart } = table(t);
  await flow.start(clock, opening);
  const original = current();
  const input = discard(original);
  db.exec(`CREATE TRIGGER reject_save BEFORE UPDATE ON current_hand
    BEGIN SELECT RAISE(ABORT, 'write failed'); END`);
  await assert.rejects(flow.receive(original, state.at, sender, input), /write failed/);
  assert.equal(state.published, 1);
  db.exec("DROP TRIGGER reject_save");
  const resumed = restart();
  const saved = resumed.current();
  assert.equal(saved.version, 0);
  assert.equal(saved.accepted.length, 0);
  assert.equal(await resumed.flow.receive(saved, state.at, sender, input), "accepted");
  assert.equal(resumed.current().accepted.length, 1);
});

test("T22 Alarm 登録失敗で局面・処理済み記録・予約を一括で戻す", async (t) => {
  const { clock, flow, current, state, restart } = table(t);
  await flow.start(clock, opening);
  const previous = current();
  state.alarm = previous.clock.decision!.deadline;
  state.failure = "alarm";
  await assert.rejects(flow.receive(previous, state.at, sender, discard(previous)), /alarm/);
  const restored = restart().current();
  assert.equal(restored.version, 0);
  assert.equal(restored.accepted.length, 0);
  assert.deepEqual(restored.clock, previous.clock);
  assert.equal(state.alarm, previous.clock.decision!.deadline);
  assert.equal(state.published, 1);
});

test("T11/T22 切断期限を優先し、未提示のまま期限を越えたら敗北でなく保留", async (t) => {
  const { clock, flow, state, restart } = table(t);
  const lost = adjudicate(clock, 100, { type: "disconnect", matchId: clock.matchId, ...sender });
  state.at = 59_100;
  state.prepareDelay = 1_000;
  assert.equal(await flow.start(lost.clock, opening), "held");
  assert.equal(state.alarm, 60_100);
  state.alarm = null;
  const resumed = restart();
  assert.equal(await resumeHand(resumed.store, resumed.flow), "held");
  assert.equal(resumed.current().clock.result, null);
  assert.equal(resumed.current().clock.decision, null);
  assert.equal(state.published, 0);
  assert.equal(state.alarm, null);
});

for (const offset of [-1, 0, 1]) {
  test(`T11/T22 独立照合で未提示の片側切断期限 ${offset}ms を再検証する`, async (t) => {
    const { clock, flow, state, restart } = table(t);
    clock.connections.A.disconnectedAt = 100;
    state.failure = "open";
    await assert.rejects(flow.start(clock, opening), /open/);
    state.failure = "";
    state.alarm = null;
    state.at = 60_100 + offset;
    const resumed = restart();
    const status = await resumeHand(resumed.store, resumed.flow, state.at);
    const saved = restart().current();
    if (offset < 0) {
      assert.equal(status, "opened");
      assert.equal(saved.clock.decision?.openedAt, state.at);
      assert.equal(saved.clock.result, null);
      assert.equal(state.alarm, 60_100);
    } else {
      assert.equal(status, "ended");
      assert.equal(saved.kind, "cancelled");
      assert.ok(!("replay" in saved));
      assert.deepEqual(flow.outcome(saved), {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60_100,
      });
      assert.equal(state.published, 0);
      assert.equal(await resumeHand(resumed.store, resumed.flow, state.at + 1), "ignored");
      assert.deepEqual(resumed.current(), saved);
    }
  });
}

test("T16/T22 同期失敗や照合中の期限越えだけでは無効にせず、次の照合で再判定する", async (t) => {
  const { clock, flow, state, store, current } = table(t);
  clock.connections.A.disconnectedAt = 100;
  state.failure = "open";
  await assert.rejects(flow.start(clock, opening), /open/);
  state.failure = "";
  state.at = 60_099;
  state.prepareDelay = 2;
  assert.equal(await resumeHand(store, flow, state.at), "held");
  assert.equal(current().clock.result, null);
  state.failure = "sync";
  await assert.rejects(resumeHand(store, flow, state.at), /sync/);
  assert.equal(current().clock.result, null);
  state.failure = "";
  assert.equal(await resumeHand(store, flow, state.at), "ended");
  assert.deepEqual(current().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
});

test("T22 期限後でも再生や無効の保存に失敗したときは結果を確定しない", async (t) => {
  const { db, clock, flow, store, state, current, restart } = table(t);
  clock.connections.A.disconnectedAt = 100;
  state.failure = "open";
  await assert.rejects(flow.start(clock, opening), /open/);
  const pending = current();
  state.failure = "";
  state.at = 60_101;
  const broken = createHandFlow(
    {
      ...engine,
      run() {
        throw Error("replay");
      },
    },
    store,
    () => state.at,
  );
  await assert.rejects(resumeHand(store, broken, state.at), /replay/);
  assert.deepEqual(current(), pending);
  db.exec(`CREATE TRIGGER write_failure BEFORE UPDATE ON current_hand
    BEGIN SELECT RAISE(ABORT, 'unavailable'); END`);
  await assert.rejects(resumeHand(store, flow, state.at), /unavailable/);
  assert.deepEqual(restart().current(), pending);
  db.exec("DROP TRIGGER write_failure");
  assert.equal(await resumeHand(store, flow, state.at), "ended");
  assert.equal(flow.outcome(current()).kind, "invalid");
  assert.equal(state.published, 0);
});

test("T22 提示後に消失したAlarmを元の期限で再設定し、受付を再発行しない", async (t) => {
  const { clock, flow, state, current, restart } = table(t);
  await flow.start(clock, opening);
  const before = current();
  state.alarm = null;
  state.at = 61_000;
  const resumed = restart();
  assert.equal(await resumeHand(resumed.store, resumed.flow, state.at), "ignored");
  assert.deepEqual(resumed.current(), before);
  assert.equal(state.alarm, before.clock.decision!.deadline);
  assert.equal(state.published, 1);
});

test("T11/T16 正常な打牌の通知準備中に相手の切断期限が来ても障害扱いしない", async (t) => {
  const { clock, flow, state, current, restart } = table(t);
  clock.connections.B.disconnectedAt = 100;
  await flow.start(clock, opening);
  state.at = 60_099;
  state.prepareDelay = 2;
  await flow.receive(current(), state.at, sender, discard(current()));
  const resumed = restart();
  await resumeHand(resumed.store, resumed.flow, state.at);
  assert.deepEqual(resumed.current().clock.result, { kind: "disconnect", loser: "B", at: 60_100 });
  assert.equal(resumed.current().version, 1);
});

test("T22/T23 双方不在を解除した復帰の通知準備中に相手の期限が来ても復帰を失わない", async (t) => {
  const { clock, flow, state, current, restart } = table(t);
  clock.connections.A.disconnectedAt = 100;
  clock.connections.B.disconnectedAt = 55_100;
  state.at = 55_100;
  state.failure = "open";
  await assert.rejects(flow.start(clock, opening), /open/);
  state.failure = "";
  state.at = 60_099;
  state.prepareDelay = 2;
  await flow.presence(current(), state.at, { seat: "B", generation: 2 }, "reconnect");
  state.at = 65_100;
  const resumed = restart();
  await resumeHand(resumed.store, resumed.flow, state.at);
  assert.equal(resumed.current().clock.connections.B.disconnectedAt, null);
  assert.deepEqual(resumed.current().clock.result, {
    kind: "invalid",
    reason: "serviceFailure",
    at: 60_100,
  });
});

for (const returning of ["A", "B", null] as const) {
  test(`T22/T23 未提示でAの期限をまたぐ双方不在、62秒に復帰する席=${returning}`, async (t) => {
    const { clock, flow, state, current, restart } = table(t);
    clock.connections.A.disconnectedAt = 100;
    clock.connections.B.disconnectedAt = 55_100;
    state.at = 55_100;
    state.failure = "open";
    await assert.rejects(flow.start(clock, opening), /open/);
    state.failure = "";
    state.at = 62_100;
    if (returning) {
      const generation = clock.connections[returning].generation;
      await flow.presence(current(), state.at, { seat: returning, generation }, "reconnect");
    }
    state.at = 65_100;
    const resumed = restart();
    await resumeHand(resumed.store, resumed.flow, state.at);
    if (returning === "A") {
      assert.equal(resumed.current().clock.result, null);
      assert.equal(resumed.current().clock.connections.B.disconnectedAt, 55_100);
      assert.equal(resumed.current().clock.decision?.openedAt, 62_100);
    } else {
      assert.deepEqual(
        resumed.current().clock.result,
        returning === "B"
          ? { kind: "invalid", reason: "serviceFailure", at: 62_100 }
          : { kind: "invalid", reason: "bothMissing", at: 65_100 },
      );
    }
  });
}

test("T22/T23 未提示のまま両者が切れたら再起動後も片側だけの敗北にしない", async (t) => {
  const { clock, flow, current, state, restart } = table(t);
  const lost = adjudicate(clock, 100, { type: "disconnect", matchId: clock.matchId, ...sender });
  state.failure = "open";
  await assert.rejects(flow.start(lost.clock, opening), /open/);
  state.failure = "";
  state.at = 200;
  await flow.presence(current(), state.at, { seat: "B", generation: 2 }, "disconnect");
  const resumed = restart();
  assert.equal(resumed.current().clock.connections.B.disconnectedAt, 200);
  assert.equal(resumed.current().clock.decision, null);
  assert.equal(state.alarm, 10200);
  state.at = 60100;
  assert.equal(await resumed.flow.alarm(resumed.current(), state.at), "ended");
  assert.equal(resumed.current().clock.result?.kind, "invalid");
  assert.equal(state.published, 0);
});

for (const elapsed of [9999, 10000, 10001]) {
  test(`T23 未提示中の双方不在から${elapsed}msで復帰したときも入口時刻で裁定`, async (t) => {
    const { clock, flow, state, restart } = table(t);
    clock.connections.A.disconnectedAt = 100;
    clock.connections.B.disconnectedAt = 100;
    state.failure = "open";
    await assert.rejects(flow.start(clock, opening), /open/);
    state.failure = "";
    const resumed = restart();
    state.at = 100 + elapsed + 5;
    const outcome = await resumed.flow.presence(
      resumed.current(),
      100 + elapsed,
      sender,
      "reconnect",
    );
    if (elapsed < 10000) {
      assert.equal(outcome, "accepted");
      assert.equal(resumed.current().clock.decision?.openedAt, state.at);
      assert.deepEqual(resumed.current().clock.connections.A, {
        generation: 2,
        disconnectedAt: null,
      });
      assert.equal(resumed.current().clock.connections.B.disconnectedAt, 100);
    } else {
      assert.equal(outcome, "ended");
      assert.equal(resumed.current().clock.result?.kind, "invalid");
    }
  });
}

test("T16/T22 復帰と判断期限が重なり受付開始に失敗しても未接続の世代を有効にしない", async (t) => {
  const { clock, flow, current, state, restart } = table(t);
  await flow.start(clock, opening);
  await flow.presence(current(), 200, sender, "disconnect");
  state.at = 60100;
  state.failure = "open";
  await assert.rejects(flow.presence(current(), state.at, sender, "reconnect"), /open/);
  const resumed = restart();
  assert.equal(resumed.current().version, 1);
  assert.deepEqual(resumed.current().clock.connections.A, { generation: 1, disconnectedAt: 200 });
  state.failure = "";
  state.at++;
  assert.equal(
    await resumed.flow.presence(resumed.current(), state.at, sender, "reconnect"),
    "accepted",
  );
  assert.equal(resumed.current().version, 1);
  assert.equal(resumed.current().clock.connections.A.generation, 2);
});

test("T23 双方不在なら早い期限に更新し、無効確定後は山を残さず再予約しない", async (t) => {
  const { clock, flow, current, store, state, restart } = table(t);
  await flow.start(clock, opening);
  for (const seat of ["A", "B"] as const) {
    const hand = current();
    const step = adjudicate(hand.clock, ++state.at, {
      type: "disconnect",
      seat,
      matchId: clock.matchId,
      generation: clock.connections[seat].generation,
    });
    await store.save({ ...hand, clock: step.clock });
  }
  assert.equal(state.alarm, 10_102);
  state.alarm = null;
  const resumed = restart();
  assert.equal(await resumed.flow.alarm(resumed.current(), 10_102), "ended");
  const ended = resumed.current();
  assert.equal(ended.kind, "cancelled");
  assert.equal(ended.clock.result?.kind, "invalid");
  assert.ok(!("replay" in ended));
  assert.equal(await resumeHand(resumed.store, resumed.flow), "ignored");
  assert.equal(state.alarm, null);
});

for (const at of [60_099, 60_100]) {
  test(`a saved failed resume marker survives restart at ${at}`, async (t) => {
    const { clock, flow, current, state, store, restart } = table(t);
    await flow.start(clock, opening);
    await flow.presence(current(), 100, sender, "disconnect");
    const disconnected = current();
    await store.save({
      ...disconnected,
      clock: {
        ...disconnected.clock,
        connections: {
          ...disconnected.clock.connections,
          A: { ...disconnected.clock.connections.A, failedResume: true },
        },
      },
    });
    const resumed = restart();
    assert.equal(resumed.current().clock.connections.A.failedResume, true);
    state.at = at;
    if (at < 60_100) {
      assert.equal(
        await resumed.flow.presence(resumed.current(), at, sender, "reconnect"),
        "accepted",
      );
      const saved = restart().current();
      assert.deepEqual(saved.clock.connections.A, { generation: 2, disconnectedAt: null });
      assert.deepEqual(saved.clock.decision, disconnected.clock.decision);
      assert.equal(await resumed.flow.presence(saved, at, sender, "reconnect"), "ignored");
    } else {
      assert.equal(await resumed.flow.alarm(resumed.current(), at), "ended");
      assert.deepEqual(restart().current().clock.result, {
        kind: "invalid",
        reason: "serviceFailure",
        at: 60_100,
      });
    }
  });
}

test("a surrender before the match start is not saved and a later action still succeeds", async (t) => {
  const { clock, flow, current, state, restart } = table(t);
  await flow.start(clock, opening);
  const before = current();
  const alarm = state.alarm;
  const input = { type: "surrender", matchId: clock.matchId, handId: opening.handId, version: 0 };
  await assert.rejects(
    flow.receive(before, before.startedAt - 1, sender, input),
    /Invalid hand result time/,
  );
  assert.deepEqual(restart().current(), before);
  assert.equal(state.alarm, alarm);
  assert.equal(state.published, 1);
  assert.equal(await flow.receive(restart().current(), before.startedAt, sender, input), "ended");
  assert.deepEqual(restart().current().clock.result, {
    kind: "surrender",
    loser: "A",
    at: before.startedAt,
  });
});

test("T11/T20 降参保存と戦績反映の再試行を同時に予約し、停止しても再裁定しない", async (t) => {
  const { clock, flow, current, state, restart, rowsWritten } = table(t);
  await flow.start(clock, opening);
  const input = { type: "surrender", matchId: clock.matchId, handId: opening.handId, version: 0 };
  state.alarm = null;
  state.failure = "alarm";
  await assert.rejects(flow.receive(current(), 200, sender, input), /alarm/);
  assert.equal(current().clock.result, null);
  state.failure = "";
  assert.equal(await flow.receive(current(), 201, sender, input), "ended");
  const count = rowsWritten();
  const resumed = restart();
  assert.ok(state.alarm);
  assert.deepEqual(resumed.current().clock.result, { kind: "surrender", loser: "A", at: 201 });
  assert.equal(await resumed.flow.alarm(resumed.current(), state.alarm), "ignored");
  assert.equal(rowsWritten(), count);
});

test("T16/T22 保存された判断期限が短縮されていても自動打牌せず復旧を止める", async (t) => {
  const { db, flow, clock, current, restart, state } = table(t);
  await flow.start(clock, opening);
  const decision = current().clock.decision!;
  state.at = decision.openedAt + 1;
  db.prepare(
    "UPDATE current_hand SET snapshot = json_set(snapshot, '$.clock.decision.deadline', ?)",
  ).run(state.at);
  const resumed = restart();
  await assert.rejects(
    async () => resumed.flow.alarm(resumed.current(), state.at),
    /Invalid hand snapshot/,
  );
  assert.equal(state.published, 1);
});

test("T16 考慮時間を消費済みなら短い期限をそのまま復元する", async (t) => {
  const { flow, clock, current, restart, state } = table(t);
  await flow.start(clock, opening);
  const original = current();
  state.at += 55_000;
  await flow.receive(original, state.at, sender, discard(original));
  const resumed = restart();
  assert.equal(await resumeHand(resumed.store, resumed.flow), "ignored");
  assert.equal(resumed.current().clock.decision!.deadline, state.at + 25_000);
});

test("T20 対戦終了印のない旧形式の飛び精算を後続の降参で上書きしない", async (t) => {
  const { db, flow, clock, current, restart } = table(t);
  await flow.start(clock, opening);
  const hand = current();
  const legacy = {
    handId: hand.handId,
    settlementId: hand.handId,
    kind: "settled",
    dealer: "A",
    honba: 0,
    accepted: [],
    version: 1,
    clock: { ...hand.clock, decision: null },
    startedAt: hand.startedAt,
    result: {
      status: "win_settled",
      points: [244000, -44000],
      deposits: 0,
      phase: { kind: "ended", outcome: { kind: "win", winner: 0 } },
    },
  };
  const update = db.prepare("UPDATE current_hand SET format = 1, snapshot = ?");
  update.run(
    JSON.stringify({ ...legacy, clock: { ...legacy.clock, result: { kind: "settled", at: 200 } } }),
  );
  assert.equal(restart().current().match.wins.A, 1);
  update.run(JSON.stringify(legacy));
  assert.throws(restart().current, /Invalid hand snapshot/);
});

test("T20 通常終了の勝者や終了理由が保存した残高・形式と違えば反映を止める", async (t) => {
  const { db, flow, clock, current, restart } = table(t);
  await flow.start(clock, opening);
  const first = current();
  const settled = {
    kind: "settled",
    handId: first.handId,
    settlementId: first.handId,
    dealer: "A",
    honba: 0,
    accepted: [],
    version: 21,
    startedAt: first.startedAt,
    match: { ...first.match, mode: "east", handNumber: 2 },
    clock: { ...first.clock, decision: null, result: { kind: "settled", at: 200 } },
    result: {
      status: "draw_settled",
      points: [103000, 97000],
      deposits: 0,
      phase: {
        kind: "ended",
        outcome: { kind: "draw", declared: [true, false], offenders: [], delta: [3000, -3000] },
      },
      progress: { kind: "finished", reason: "scheduled", winner: 0 },
    },
  };
  const write = db.prepare("UPDATE current_hand SET snapshot = ?");
  write.run(JSON.stringify(settled));
  assert.equal(restart().current().kind, "settled");
  for (const winner of [1, null]) {
    const bad = { ...settled.result, progress: { ...settled.result.progress, winner } };
    write.run(JSON.stringify({ ...settled, result: bad }));
    assert.throws(restart().current, /Invalid hand snapshot/);
  }
  for (const mode of ["deathmatch", "half"]) {
    write.run(JSON.stringify({ ...settled, match: { ...settled.match, mode } }));
    assert.throws(restart().current, /Invalid hand snapshot/);
  }
});

test("T20 旧形式の初局の期限と世代を維持し、次の操作で通算を含む形式に移行する", async (t) => {
  const { db, flow, clock, current, restart, state } = table(t);
  await flow.start(clock, opening);
  const first = current();
  db.exec("UPDATE current_hand SET format = 1, snapshot = json_remove(snapshot, '$.match')");
  const resumed = restart();
  assert.deepEqual(resumed.current(), first);
  await resumed.flow.receive(resumed.current(), state.at, sender, discard(first));
  assert.equal(db.prepare("SELECT format FROM current_hand").get()!.format, 2);
  assert.equal(resumed.current().version, 1);
});

test("保存形式・ルール版の不一致、壊れた局面を新規卓と誤認せず履歴をエラーに含めない", async (t) => {
  const { db, flow, clock, store } = table(t);
  await flow.start(clock, opening);
  const original = store.load()!;
  db.exec("UPDATE current_hand SET format = 3");
  assert.throws(store.load, /Unsupported hand snapshot/);
  await assert.rejects(store.save(original), /Hand snapshot not saved/);
  db.exec("UPDATE current_hand SET format = 2, rules = 'other'");
  assert.throws(store.load, /Unsupported hand snapshot/);
  db.exec("UPDATE current_hand SET rules = '0.11'");
  for (const snapshot of [
    "sensitive-data",
    "null",
    "{}",
    '{"kind":"playing"}',
    JSON.stringify({ ...original, version: 9 }),
    JSON.stringify({ ...original, clock: { ...original.clock, lastReceiptId: 3 } }),
  ]) {
    db.prepare("UPDATE current_hand SET snapshot = ?").run(snapshot);
    assert.throws(store.load, { message: "Invalid hand snapshot" });
  }
});
