import assert from "node:assert/strict";
import test from "node:test";
import type { Hand } from "./hand-model.ts";
import { resumeHand } from "./hand-recovery.ts";

type Status = "held" | "opened" | "ignored" | "ended";

function fixture(
  options: {
    empty?: boolean;
    missingAfterRecovery?: boolean;
    failure?: string;
    status?: Status;
  } = {},
) {
  const calls: string[] = [];
  const first = {} as Hand;
  const saved = {} as Hand;
  let loads = 0;
  const store = {
    load() {
      calls.push("load");
      if (options.empty || (loads++ > 0 && options.missingAfterRecovery)) return null;
      return loads === 1 ? first : saved;
    },
    async schedule(hand: Hand, recovering: boolean) {
      assert.equal(hand, first);
      assert.equal(recovering, true);
      calls.push("schedule");
      if (options.failure === "schedule") throw new Error("schedule");
    },
    async sync() {
      calls.push("sync");
      if (options.failure === "sync") throw new Error("sync");
    },
  };
  const flow = {
    async recover(hand: Hand) {
      assert.equal(hand, first);
      calls.push("recover");
      return options.status ?? "held";
    },
    async resolveHeld(hand: Hand, at: number) {
      assert.equal(hand, saved);
      assert.equal(at, 123);
      calls.push("resolveHeld");
      return "ended" as const;
    },
  };
  return { calls, store, flow };
}

test("empty recovery does not schedule or synchronize", async () => {
  const { calls, store, flow } = fixture({ empty: true });
  assert.equal(await resumeHand(store, flow, 123), "empty");
  assert.deepEqual(calls, ["load"]);
});

test("normal alarm keeps a held hand without reloading", async () => {
  const { calls, store, flow } = fixture();
  assert.equal(await resumeHand(store, flow), "held");
  assert.deepEqual(calls, ["load", "schedule", "sync", "recover"]);
});

test("independent inspection reloads only a held hand and uses the entry time", async () => {
  const { calls, store, flow } = fixture();
  assert.equal(await resumeHand(store, flow, 123), "ended");
  assert.deepEqual(calls, ["load", "schedule", "sync", "recover", "load", "resolveHeld"]);
});

test("completed recovery does not reload during independent inspection", async () => {
  for (const status of ["opened", "ignored", "ended"] as const) {
    const { calls, store, flow } = fixture({ status });
    assert.equal(await resumeHand(store, flow, 123), status);
    assert.deepEqual(calls, ["load", "schedule", "sync", "recover"]);
  }
});

test("schedule or sync failure prevents recovery", async () => {
  for (const failure of ["schedule", "sync"]) {
    const { calls, store, flow } = fixture({ failure });
    await assert.rejects(resumeHand(store, flow, 123), { message: failure });
    assert.deepEqual(
      calls,
      failure === "schedule" ? ["load", "schedule"] : ["load", "schedule", "sync"],
    );
  }
});

test("a missing hand after recovery is an error", async () => {
  const { calls, store, flow } = fixture({ missingAfterRecovery: true });
  await assert.rejects(resumeHand(store, flow, 123), { message: "Missing hand during recovery" });
  assert.deepEqual(calls, ["load", "schedule", "sync", "recover", "load"]);
});
