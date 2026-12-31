import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createClock } from "./deadlines.ts";
import { createHandFlow, type Hand, type HandStore } from "./hand.ts";
import { createTableEngine } from "./round-engine.ts";

const module = new WebAssembly.Module(
  readFileSync(
    new URL(
      "../../engine-wasm/target/wasm32-unknown-unknown/release/chinitsu_engine_wasm.wasm",
      import.meta.url,
    ),
  ),
);
const tileIds = Array.from({ length: 36 }, (_, i) => i.toString(16).padStart(32, "f"));
const order = Array.from({ length: 36 }, (_, i) => i);

type Engine = ReturnType<typeof createTableEngine>;

function instrument(t: test.TestContext) {
  const Original = WebAssembly.Instance;
  const calls: number[] = [];
  let instances = 0;
  let fault: Error | null = null;
  let faultAt = 0;
  let injected = 0;
  class Instance extends Original {
    constructor(source: WebAssembly.Module, imports?: WebAssembly.Imports) {
      const id = ++instances;
      const host = imports!.chinitsu_host as {
        read_word: (offset: number) => number;
        write_word: (offset: number, word: number, len: number) => void;
      };
      super(source, {
        ...imports,
        chinitsu_host: {
          read_word(offset: number) {
            if (offset === 0) calls.push(id);
            return host.read_word(offset);
          },
          write_word(offset: number, word: number, len: number) {
            if (fault && calls.length >= faultAt && offset >= 4) {
              const error = fault;
              fault = null;
              injected++;
              throw error;
            }
            host.write_word(offset, word, len);
          },
        },
      });
    }
  }
  WebAssembly.Instance = Instance;
  t.after(() => {
    WebAssembly.Instance = Original;
  });
  return {
    calls,
    instances: () => instances,
    injected: () => injected,
    failNext: (error: Error, call = 1) => {
      fault = error;
      faultAt = calls.length + call;
    },
  };
}

function table(engine: Engine) {
  const writes: Hand[] = [];
  const record = (hand: Hand): undefined => {
    writes.push(structuredClone(hand));
  };
  const store: HandStore = {
    save: async (hand) => record(hand),
    prepareOpen: async () => record,
  };
  const flow = createHandFlow(engine, store, () => 100);
  const restored = createHandFlow(engine, store, () => 100);
  const current = () => structuredClone(writes.at(-1)!);
  async function start() {
    await flow.start(
      createClock("match", { A: 1, B: 1 }),
      { handId: "hand", dealer: "A", points: [99000, 99000], deposits: 2, honba: 0 },
      { order, tileIds },
    );
  }
  async function surrender() {
    const hand = current();
    assert.equal(
      await flow.receive(
        hand,
        200,
        { seat: "A", generation: 1 },
        {
          type: "surrender",
          matchId: "match",
          handId: "hand",
          version: hand.version,
        },
      ),
      "ended",
    );
    const saved = current();
    assert.equal(saved.kind, "cancelled");
    return saved;
  }
  return { flow, restored, writes, current, start, surrender };
}

function sameError(error: Error) {
  return (actual: unknown) => {
    assert.equal(actual, error);
    return true;
  };
}

test("T11/T22 a failed replay is not retried and existing flows recover independently", async (t) => {
  const probe = instrument(t);
  const engine = createTableEngine(module);
  const run = engine.run;
  const finalize = engine.finalize;
  const first = table(engine);
  const other = table(createTableEngine(module));
  await first.start();
  await other.start();
  const saved = first.current();
  assert.equal(saved.kind, "playing");
  const before = first.flow.view(saved, "A");
  const firstInstance = probe.calls.at(-1);
  const otherBefore = other.flow.view(other.current(), "A");
  const otherInstance = probe.calls.at(-1);
  assert.notEqual(firstInstance, otherInstance);
  const count = probe.calls.length;
  const instances = probe.instances();
  const writes = first.writes.length;
  const failure = new Error("synthetic host write failure");
  probe.failNext(failure);
  assert.throws(() => first.flow.view(saved, "A"), sameError(failure));
  assert.equal(probe.injected(), 1);
  assert.equal(probe.calls.length, count + 1);
  assert.equal(probe.calls.at(-1), firstInstance);
  assert.equal(probe.instances(), instances);
  assert.equal(first.writes.length, writes);
  assert.deepEqual(first.current(), saved);

  assert.deepEqual(first.restored.view(first.current(), "A"), before);
  const replacement = probe.calls.at(-1);
  assert.notEqual(replacement, firstInstance);
  assert.deepEqual(first.flow.view(first.current(), "A"), before);
  assert.equal(probe.calls.at(-1), replacement);
  assert.deepEqual(other.flow.view(other.current(), "A"), otherBefore);
  assert.equal(probe.calls.at(-1), otherInstance);
  const fresh = table(createTableEngine(module));
  await fresh.start();
  assert.notEqual(probe.calls.at(-1), firstInstance);
  assert.notEqual(probe.calls.at(-1), otherInstance);
  assert.notEqual(probe.calls.at(-1), replacement);
  assert.equal(run(saved.replay).status, "ongoing");
  assert.equal(probe.calls.at(-1), replacement);
  assert.deepEqual(finalize([99000, 99000], 2), {
    points: [100000, 100000],
    bankrupt: null,
  });
  assert.equal(probe.calls.at(-1), replacement);
  assert.equal(engine.run, run);
  assert.equal(engine.finalize, finalize);
});

test("T11/T20 a replay failure during an action leaves no partial or duplicate commit", async (t) => {
  const probe = instrument(t);
  const first = table(createTableEngine(module));
  await first.start();
  const saved = first.current();
  assert.ok(saved.clock.decision);
  const request = {
    matchId: "match",
    handId: "hand",
    version: saved.version,
    receiptId: saved.clock.decision.receiptId,
    operationId: "discard-once",
    action: { type: "discard" },
    tileIds: [tileIds[order[26]]],
  };
  const sender = { seat: "A", generation: 1 } as const;
  const writes = first.writes.length;
  const count = probe.calls.length;
  const failure = new Error("synthetic action replay failure");
  probe.failNext(failure, 2);
  await assert.rejects(first.flow.receive(saved, 101, sender, request), sameError(failure));
  assert.equal(probe.calls.length, count + 2);
  assert.equal(probe.injected(), 1);
  assert.equal(first.writes.length, writes);
  assert.deepEqual(first.current(), saved);

  assert.equal(await first.restored.receive(saved, 101, sender, request), "accepted");
  const applied = first.current();
  assert.equal(applied.kind, "playing");
  assert.equal(applied.version, 1);
  assert.deepEqual(applied.replay.actions, [{ seat: 0, kind: "discard", tile: order[26] }]);
  assert.equal(applied.accepted.length, 1);
  const committedWrites = first.writes.length;
  assert.equal(await first.flow.receive(applied, 102, sender, request), "duplicate");
  assert.equal(first.writes.length, committedWrites);
  assert.deepEqual(first.current(), applied);
});

test("T20/T22 a failed replay does not block finalizing a separately saved surrender", async (t) => {
  const probe = instrument(t);
  const engine = createTableEngine(module);
  const first = table(engine);
  await first.start();
  const playing = first.current();
  assert.equal(playing.kind, "playing");
  const saved = await first.surrender();
  const writes = first.writes.length;
  const oldInstance = probe.calls.at(-1);
  const count = probe.calls.length;
  const failure = new Error("synthetic replay failure");
  probe.failNext(failure);
  assert.throws(() => engine.run(playing.replay), sameError(failure));
  assert.equal(probe.calls.length, count + 1);
  assert.equal(probe.calls.at(-1), oldInstance);
  assert.equal(first.writes.length, writes);
  assert.deepEqual(first.current(), saved);
  const result = first.flow.outcome(saved);
  assert.equal(result.kind, "surrender");
  assert.deepEqual(result.points, { A: 100000, B: 100000 });
  assert.notEqual(probe.calls.at(-1), oldInstance);
  assert.equal(first.writes.length, writes);
  assert.deepEqual(first.current(), saved);
});

test("T20/T22 a failed finalization propagates once and saved balances are finalized once", async (t) => {
  const probe = instrument(t);
  const engine = createTableEngine(module);
  const first = table(engine);
  await first.start();
  const saved = await first.surrender();
  const writes = first.writes.length;
  const oldInstance = probe.calls.at(-1);
  const count = probe.calls.length;
  const instances = probe.instances();
  const failure = new Error("synthetic finalization failure");
  probe.failNext(failure);
  assert.throws(() => first.flow.outcome(saved), sameError(failure));
  assert.equal(probe.injected(), 1);
  assert.equal(probe.calls.length, count + 1);
  assert.equal(probe.calls.at(-1), oldInstance);
  assert.equal(probe.instances(), instances);
  assert.equal(first.writes.length, writes);
  assert.deepEqual(first.current(), saved);

  const recovered = first.restored.outcome(first.current());
  assert.deepEqual(recovered, {
    kind: "surrender",
    loser: "A",
    at: 200,
    points: { A: 100000, B: 100000 },
    wins: { A: 0, B: 0 },
    chombos: { A: 0, B: 0 },
    durationMs: 100,
  });
  const replacement = probe.calls.at(-1);
  assert.notEqual(replacement, oldInstance);
  assert.deepEqual(first.flow.outcome(first.current()), recovered);
  assert.equal(probe.calls.at(-1), replacement);
  assert.equal(first.writes.length, writes);
  assert.deepEqual(first.current(), saved);
});

test("normal calls reuse the instance and invalid inputs retain bridge semantics", async (t) => {
  const probe = instrument(t);
  const engine = createTableEngine(module);
  const first = table(engine);
  await first.start();
  const saved = first.current();
  assert.equal(saved.kind, "playing");
  const initial = probe.calls.at(-1);
  const result = engine.run(saved.replay);
  assert.equal(result.status, "ongoing");
  assert.deepEqual(engine.run(saved.replay), result);
  assert.deepEqual(engine.finalize([99000, 99000], 2), {
    points: [100000, 100000],
    bankrupt: null,
  });
  assert.equal(probe.calls.at(-1), initial);
  assert.equal(probe.instances(), 1);
  assert.throws(() => engine.run({ ...saved.replay, order: [] }), {
    name: "TypeError",
    message: "Invalid replay request shape",
  });
  assert.deepEqual(engine.run({ ...saved.replay, points: [100001, 99999] }), {
    status: "error",
    error: "invalid_balances",
  });
  assert.throws(() => engine.finalize([99000, 99000], 0), {
    name: "RangeError",
    message: "Invalid finalization: invalid_balances",
  });
  assert.throws(() => engine.finalize([99000, 99000], -1), {
    name: "RangeError",
    message: "Invalid deposits",
  });
  assert.deepEqual(engine.run(saved.replay), result);
  assert.deepEqual(engine.finalize([99000, 99000], 2), {
    points: [100000, 100000],
    bankrupt: null,
  });
});
