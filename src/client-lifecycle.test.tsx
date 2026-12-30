import { afterEach, expect, it, vi } from "vitest";
import { createClient, type State } from "./client";
import { post } from "./client-session";
import { createRematch } from "./result/rematch-state";
import { createBoardChannel } from "./board/channel";
import { initialInteraction, transition } from "./board/interaction";
import { sharedActionResolved } from "./board/permissions";
import type { BoardSnapshot, ConfirmedInput } from "./board/protocol";

const room = {
  roomId: "11111111-1111-4111-8111-111111111111",
  mode: "deathmatch" as const,
  status: "waiting" as const,
  expiresAt: 100_000,
  revision: 1,
  seat: "A" as const,
  names: { A: "A", B: "B" },
  ready: { A: false, B: false },
};
const player = { points: 100_000, handCount: 13, riichi: null, river: [], melds: [] } as const;
const snapshot: BoardSnapshot = {
  matchId: "match",
  handId: "hand",
  version: 1,
  board: {
    seat: "A",
    dealer: "A",
    honba: 0,
    deposits: 0,
    wallRemaining: 8,
    players: { A: player, B: player },
    status: "ongoing",
    hand: { concealed: [], drawn: { rank: 5, id: "drawn" } },
    phase: { kind: "discard", seat: "A" },
  },
  decision: { receiptId: 1, openedAt: 1, deadline: 100, phase: "discard", seat: "A" },
  reserveMs: { A: 40_000, B: 40_000 },
  lastOperationId: null,
};
const input: ConfirmedInput = {
  matchId: "match",
  handId: "hand",
  version: 1,
  receiptId: 1,
  operationId: "operation",
  action: { type: "discard" },
  tileIds: ["drawn"],
};

class Socket extends EventTarget {
  static instances: Socket[] = [];
  readyState = 1;
  added = { message: 0, close: 0 };
  removed = { message: 0, close: 0 };
  send = vi.fn();
  constructor() {
    super();
    Socket.instances.push(this);
  }
  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) {
    if (type === "message" || type === "close") this.added[type]++;
    super.addEventListener(type, listener, options);
  }
  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) {
    if (type === "message" || type === "close") this.removed[type]++;
    super.removeEventListener(type, listener, options);
  }
  message(value: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) }));
  }
  close(code = 1006) {
    this.readyState = 3;
    this.dispatchEvent(Object.assign(new Event("close"), { code }));
  }
}

class ReportingSocket {
  static instances: ReportingSocket[] = [];
  readyState = 1;
  listeners = { message: new Set<EventListener>(), close: new Set<EventListener>() };
  errors: unknown[] = [];
  onError?: (error: unknown) => void;
  constructor(
    _url: string,
    readonly protocols: string[],
  ) {
    ReportingSocket.instances.push(this);
  }
  addEventListener(type: "message" | "close", listener: EventListener) {
    this.listeners[type].add(listener);
  }
  removeEventListener(type: "message" | "close", listener: EventListener) {
    this.listeners[type].delete(listener);
  }
  emit(type: "message" | "close", event: Event) {
    const listeners = [...this.listeners[type]];
    for (const listener of listeners) {
      if (!this.listeners[type].has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        this.errors.push(error);
        this.onError?.(error);
      }
    }
  }
  close(code = 1006) {
    this.readyState = 3;
    this.emit("close", Object.assign(new Event("close"), { code }));
  }
  send() {}
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Socket.instances = [];
  ReportingSocket.instances = [];
});

async function connect() {
  const saved = new Map<string, string>();
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
    removeItem: (key: string) => saved.delete(key),
  });
  const replies = [{ nickname: "A", nicknameVersion: 0, sessionId: "session" }, { room }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(replies.shift())),
  );
  const states: State[] = [];
  const client = createClient((state) => states.push(state));
  await client.start();
  return { client, states, socket: Socket.instances[0], saved };
}

it("reconnects once after a disconnect observer throws", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", new EventTarget());
  const replies = [{ nickname: "A", nicknameVersion: 0, sessionId: "session" }, { room }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(replies.shift())),
  );
  vi.stubGlobal("WebSocket", ReportingSocket);
  const failure = new Error("observer failure");
  let failOnDisconnect = false;
  const client = createClient((state) => {
    if (failOnDisconnect && state.board.connection === "disconnected") {
      failOnDisconnect = false;
      throw failure;
    }
  });
  await client.start();
  const socket = ReportingSocket.instances[0];
  socket.emit(
    "message",
    new MessageEvent("message", {
      data: JSON.stringify({ type: "lobby", room, generation: 4, connectionId: "connection" }),
    }),
  );
  failOnDisconnect = true;
  socket.close();
  expect(socket.errors).toEqual([failure]);
  expect(vi.getTimerCount()).toBe(1);
  socket.close();
  vi.advanceTimersByTime(999);
  expect(ReportingSocket.instances).toHaveLength(1);
  vi.advanceTimersByTime(1);
  expect(ReportingSocket.instances).toHaveLength(2);
  expect(ReportingSocket.instances[1].protocols.at(-1)).toBe("g.4");
  client.dispose();
});

it.each(["disposed", "replaced"] as const)(
  "does not reconnect after the observer throws on %s",
  async (outcome) => {
    vi.useFakeTimers();
    vi.stubGlobal("location", new URL("https://example.test/"));
    vi.stubGlobal("window", new EventTarget());
    const replies = [{ nickname: "A", nicknameVersion: 0, sessionId: "session" }, { room }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(replies.shift())),
    );
    vi.stubGlobal("WebSocket", ReportingSocket);
    const failure = new Error("observer failure");
    let fail = false;
    const client = createClient((state) => {
      if (fail && state.board.connection === (outcome === "disposed" ? "disconnected" : outcome)) {
        fail = false;
        if (outcome === "disposed") client.dispose();
        throw failure;
      }
    });
    await client.start();
    const socket = ReportingSocket.instances[0];
    socket.emit(
      "message",
      new MessageEvent("message", {
        data: JSON.stringify({ type: "lobby", room, generation: 4, connectionId: "connection" }),
      }),
    );
    fail = true;
    socket.close(outcome === "replaced" ? 4001 : 1006);
    expect(socket.errors).toEqual([failure]);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(ReportingSocket.instances).toHaveLength(1);
    client.dispose();
  },
);

it("reports each close observer error before the next notification", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", new EventTarget());
  const replies = [{ nickname: "A", nicknameVersion: 0, sessionId: "session" }, { room }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(replies.shift())),
  );
  vi.stubGlobal("WebSocket", ReportingSocket);
  const failures = [new Error("first"), new Error("second")];
  const trace: string[] = [];
  let observing = false;
  let notifications = 0;
  const client = createClient((state) => {
    if (!observing) return;
    trace.push(`state:${state.board.connection}:${state.error ? "retry" : "none"}`);
    throw failures[notifications++];
  });
  await client.start();
  const socket = ReportingSocket.instances[0];
  socket.emit(
    "message",
    new MessageEvent("message", {
      data: JSON.stringify({ type: "lobby", room, generation: 4, connectionId: "connection" }),
    }),
  );
  socket.onError = (error) => {
    trace.push(`report:${(error as Error).message}:${vi.getTimerCount()}`);
  };
  observing = true;
  socket.close();
  expect(trace).toEqual([
    "state:disconnected:none",
    "report:first:0",
    "state:disconnected:retry",
    "report:second:1",
  ]);
  expect(socket.errors).toEqual(failures);
  expect(vi.getTimerCount()).toBe(1);
  observing = false;
  vi.advanceTimersByTime(1000);
  expect(ReportingSocket.instances).toHaveLength(2);
  expect(ReportingSocket.instances[1].protocols.at(-1)).toBe("g.4");
  client.dispose();
});

it("stops close notification and retry when the first error report disposes the client", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", new EventTarget());
  const replies = [{ nickname: "A", nicknameVersion: 0, sessionId: "session" }, { room }];
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(replies.shift())),
  );
  vi.stubGlobal("WebSocket", ReportingSocket);
  const failure = new Error("first");
  const trace: string[] = [];
  let observing = false;
  const client = createClient((state) => {
    if (!observing) return;
    trace.push(`state:${state.board.connection}`);
    throw failure;
  });
  await client.start();
  const socket = ReportingSocket.instances[0];
  socket.emit(
    "message",
    new MessageEvent("message", {
      data: JSON.stringify({ type: "lobby", room, generation: 4, connectionId: "connection" }),
    }),
  );
  socket.onError = (error) => {
    trace.push(`report:${(error as Error).message}`);
    client.dispose();
  };
  observing = true;
  socket.close();
  expect(trace).toEqual(["state:disconnected", "report:first"]);
  expect(socket.errors).toEqual([failure]);
  expect(socket.listeners.close.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.advanceTimersByTime(1000);
  expect(ReportingSocket.instances).toHaveLength(1);
});

it("uses one message listener, two close listeners, and parses each frame once", async () => {
  const { client, socket } = await connect();
  expect(socket.added).toEqual({ message: 1, close: 2 });
  const data = JSON.stringify({ type: "snapshot", snapshot, generation: 1 });
  const parse = vi.spyOn(JSON, "parse");
  socket.dispatchEvent(new MessageEvent("message", { data }));
  expect(parse).toHaveBeenCalledTimes(1);
  client.dispose();
  expect(socket.removed).toEqual({ message: 1, close: 2 });
});

it("ignores malformed frames without stopping later message listeners", async () => {
  const { client, socket, states } = await connect();
  const count = states.length;
  const later = vi.fn();
  socket.addEventListener("message", later);
  const parse = vi.spyOn(JSON, "parse");
  for (const data of ["{", new Uint8Array([1]), "null", "[]", '"text"']) {
    socket.dispatchEvent(new MessageEvent("message", { data }));
  }
  expect(states).toHaveLength(count);
  expect(later).toHaveBeenCalledTimes(5);
  expect(parse).toHaveBeenCalledTimes(4);
  client.dispose();
});

it("cleans up listeners on replacement and executes the close hook once", () => {
  const channel = createBoardChannel(() => {});
  const first = new ReportingSocket("", []);
  const second = new ReportingSocket("", []);
  const firstClose = vi.fn();
  const secondClose = vi.fn(() => second.close());
  channel.attach(first, { afterClose: firstClose });
  expect([first.listeners.message.size, first.listeners.close.size]).toEqual([1, 2]);
  channel.attach(second, { afterClose: secondClose });
  expect([first.listeners.message.size, first.listeners.close.size]).toEqual([0, 0]);
  first.close();
  expect(firstClose).not.toHaveBeenCalled();
  second.close();
  expect(secondClose).toHaveBeenCalledOnce();
  expect([second.listeners.message.size, second.listeners.close.size]).toEqual([0, 0]);
  channel.dispose();
});

it("does not register a close hook after disposal during the connecting notification", () => {
  const socket = new ReportingSocket("", []);
  const afterClose = vi.fn();
  const channel = createBoardChannel((state) => {
    if (state.connection === "connecting") channel.dispose();
  });
  channel.attach(socket, { afterClose });
  expect([socket.listeners.message.size, socket.listeners.close.size]).toEqual([0, 0]);
  socket.close();
  expect(afterClose).not.toHaveBeenCalled();
});

it("keeps only the new socket listeners when connecting reenters attach", () => {
  const first = new ReportingSocket("", []);
  const second = new ReportingSocket("", []);
  const firstClose = vi.fn();
  const secondClose = vi.fn();
  let replaced = false;
  const channel = createBoardChannel((state) => {
    if (state.connection === "connecting" && !replaced) {
      replaced = true;
      channel.attach(second, { afterClose: secondClose });
    }
  });
  channel.attach(first, { afterClose: firstClose });
  expect([first.listeners.message.size, first.listeners.close.size]).toEqual([0, 0]);
  expect([second.listeners.message.size, second.listeners.close.size]).toEqual([1, 2]);
  first.close();
  second.close();
  expect(firstClose).not.toHaveBeenCalled();
  expect(secondClose).toHaveBeenCalledOnce();
  expect([second.listeners.message.size, second.listeners.close.size]).toEqual([0, 0]);
  channel.dispose();
});

it("uses one listener of each type for a standalone board channel", () => {
  const channel = createBoardChannel(() => {});
  const socket = new ReportingSocket("", []);
  channel.attach(socket);
  expect([socket.listeners.message.size, socket.listeners.close.size]).toEqual([1, 1]);
  channel.dispose();
  expect([socket.listeners.message.size, socket.listeners.close.size]).toEqual([0, 0]);
});

it("filters wrong generation and seat before accepting a board snapshot", async () => {
  const { client, socket, states, saved } = await connect();
  socket.message({ type: "lobby", room, generation: 2, connectionId: "connection" });
  socket.message({ type: "snapshot", snapshot, generation: 3 });
  socket.message({
    type: "snapshot",
    snapshot: { ...snapshot, board: { ...snapshot.board, seat: "B" } },
    generation: 2,
  });
  expect(states.at(-1)?.board.snapshot).toBeNull();
  socket.message({ type: "snapshot", snapshot, generation: 2 });
  expect(states.at(-1)?.board.snapshot).toEqual(snapshot);
  expect(states.at(-1)?.room?.status).toBe("starting");
  expect(JSON.parse([...saved.values()][0])).toEqual({
    roomId: room.roomId,
    seat: room.seat,
    generation: 2,
  });
  client.dispose();
});

it("stops later socket listeners for invalid snapshot generation or seat", async () => {
  const { client, socket } = await connect();
  const later = vi.fn();
  socket.addEventListener("message", later);
  socket.message({ type: "lobby", room, generation: 0, connectionId: "connection" });
  socket.message({ type: "snapshot", snapshot, generation: 0 });
  socket.message({
    type: "snapshot",
    snapshot: { ...snapshot, board: { ...snapshot.board, seat: "B" } },
    generation: 1,
  });
  expect(later).not.toHaveBeenCalled();
  socket.message({ type: "snapshot", snapshot, generation: 1 });
  expect(later).toHaveBeenCalledOnce();
  client.dispose();
});

function intervalSnapshot(): BoardSnapshot {
  return {
    ...snapshot,
    mode: "deathmatch",
    handNumber: 1,
    board: {
      ...snapshot.board,
      status: "chombo",
      hands: { A: [], B: [] },
      outcome: {
        kind: "chombo",
        offender: "A",
        reason: "invalid_tsumo",
        payment: 48_000,
        delta: { A: -48_000, B: 48_000 },
      },
    },
    decision: {
      receiptId: 2,
      openedAt: 1,
      deadline: 100,
      seat: "A",
      phase: "interval",
      submitted: false,
      drawOfferedBy: "A",
      canOfferDraw: false,
      canAcceptDraw: false,
    },
  };
}

it("does not treat two missing UI operation IDs as an offer acknowledgement", () => {
  const interval = intervalSnapshot();
  const initial = transition(initialInteraction, { type: "sync" }, interval, true).state;
  const previous = { ...initial, sent: true, sentAction: "offerDraw" as const, operationId: null };
  expect(transition(previous, { type: "sync" }, interval, true).state.sent).toBe(true);
  expect(sharedActionResolved(interval, "offerDraw", false)).toBe(false);
  expect(sharedActionResolved(interval, "offerDraw", true)).toBe(true);
  expect(sharedActionResolved(interval, "acceptDraw", false)).toBe(true);
});

it("preserves channel acknowledgement behavior for a null runtime operation ID", () => {
  const interval = intervalSnapshot();
  if (interval.decision?.phase !== "interval") throw new Error();
  const initial = {
    ...interval,
    decision: { ...interval.decision, drawOfferedBy: null, canOfferDraw: true },
  };
  const channel = createBoardChannel(() => {});
  const socket = new Socket();
  channel.attach(socket);
  socket.message({ type: "snapshot", snapshot: initial, generation: 1 });
  const offer = {
    ...input,
    receiptId: 2,
    operationId: null,
    action: { type: "offerDraw" },
    tileIds: [],
  } as unknown as ConfirmedInput;
  expect(channel.confirm(offer)).toBe(true);
  socket.message({ type: "snapshot", snapshot: interval, generation: 1 });
  expect(
    channel.confirm({
      ...offer,
      operationId: "next",
      action: { type: "nextHand" },
    }),
  ).toBe(true);
});

it.each([
  [{ type: "refresh" } as const, false],
  [{ type: "registerPasskey" } as const, false],
  [{ type: "listPasskeys" } as const, true],
  [{ type: "deleteAccount" } as const, false],
])("aborts a foreground %s and ignores its late response", async (command, registered) => {
  vi.stubGlobal("location", new URL("http://localhost:8787/"));
  vi.stubGlobal("window", new EventTarget());
  class PublicKey {
    static parseCreationOptionsFromJSON() {}
    static parseRequestOptionsFromJSON() {}
    toJSON() {}
  }
  vi.stubGlobal("PublicKeyCredential", PublicKey);
  vi.stubGlobal("navigator", { credentials: { create() {}, get() {} } });
  const signals: AbortSignal[] = [];
  let resolve!: (response: Response) => void;
  const replies = [
    Response.json({ nickname: "A", nicknameVersion: 0, sessionId: "session", registered }),
    Response.json({ room: null }),
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      const reply = replies.shift();
      if (reply) return reply;
      signals.push(init.signal as AbortSignal);
      return new Promise<Response>((done) => (resolve = done));
    }),
  );
  const states: State[] = [];
  const client = createClient((state) => states.push(state));
  await client.start();
  const pending = client.run(command);
  expect(states.at(-1)?.busy).toBe(true);
  client.dispose();
  expect(signals[0]?.aborted).toBe(true);
  const count = states.length;
  resolve(Response.json({}));
  await pending;
  expect(states).toHaveLength(count);
});

it("aborts the actual HTTP transport on its deadline without aborting the caller", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let transport!: AbortSignal;
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      transport = init.signal as AbortSignal;
      return new Promise<Response>(() => {});
    }),
  );
  const pending = post("/api/session", {}, controller.signal).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(7999);
  expect(transport.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(transport.aborted).toBe(true);
  expect(controller.signal.aborted).toBe(false);
  expect(await pending).toBeInstanceOf(TypeError);
  expect(vi.getTimerCount()).toBe(0);
});

it("shares the deadline across response headers and JSON reading", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let transport!: AbortSignal;
  let sendHeaders!: (response: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      transport = init.signal as AbortSignal;
      return new Promise<Response>((resolve) => (sendHeaders = resolve));
    }),
  );
  const pending = post("/api/session", {}, controller.signal).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(6000);
  sendHeaders({ ok: true, json: () => new Promise(() => {}) } as Response);
  await vi.advanceTimersByTimeAsync(1999);
  expect(transport.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(transport.aborted).toBe(true);
  expect(controller.signal.aborted).toBe(false);
  expect(await pending).toBeInstanceOf(TypeError);
  expect(vi.getTimerCount()).toBe(0);
});

it("interrupts concurrent requests sharing a foreground signal and replaces the transport", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      return signals.length < 3
        ? new Promise<Response>(() => {})
        : Promise.resolve(Response.json({ ok: true }));
    }),
  );
  const first = post("/api/session", {}, controller.signal).catch((error: unknown) => error);
  const second = post("/api/room", {}, controller.signal).catch((error: unknown) => error);
  expect(signals[0]).toBe(signals[1]);
  await vi.advanceTimersByTimeAsync(8000);
  expect(await first).toBeInstanceOf(TypeError);
  expect(await second).toBeInstanceOf(TypeError);
  expect(signals[0].aborted).toBe(true);
  expect(controller.signal.aborted).toBe(false);
  expect(await post("/api/session", {}, controller.signal)).toEqual({ ok: true });
  expect(signals[2]).not.toBe(signals[0]);
  expect(signals[2].aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  ["session", "fetch"],
  ["session", "json"],
  ["room", "fetch"],
  ["room", "json"],
] as const)(
  "aborts each stalled startup %s %s and ignores late replies",
  async (endpoint, stage) => {
    vi.useFakeTimers();
    vi.stubGlobal("location", new URL("https://example.test/"));
    vi.stubGlobal("window", new EventTarget());
    const signals: AbortSignal[] = [];
    const release: (() => void)[] = [];
    let online = false;
    const session = { nickname: "A", nicknameVersion: 0, sessionId: "current" };
    const fetcher = vi.fn((path: string, init: RequestInit) => {
      if (online || path !== `/api/${endpoint}`)
        return Promise.resolve(Response.json(path === "/api/session" ? session : { room: null }));
      signals.push(init.signal as AbortSignal);
      const stale = endpoint === "session" ? { ...session, sessionId: "stale" } : { room };
      if (stage === "fetch")
        return new Promise<Response>((resolve) =>
          release.push(() => resolve(Response.json(stale))),
        );
      return Promise.resolve({
        ok: true,
        json: () => new Promise((resolve) => release.push(() => resolve(stale))),
      } as Response);
    });
    vi.stubGlobal("fetch", fetcher);
    const states: State[] = [];
    const client = createClient((state) => states.push(state));
    const started = client.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await started;
    expect(states.at(-1)?.busy).toBe(false);
    expect(states.at(-1)?.error).not.toBe("");
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    online = true;
    await client.run({ type: "refresh" });
    expect(states.at(-1)?.session?.sessionId).toBe("current");
    expect(states.at(-1)?.room).toBeNull();
    const count = states.length;
    release.forEach((resolve) => resolve());
    await Promise.resolve();
    await Promise.resolve();
    expect(states).toHaveLength(count);
    client.dispose();
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("does not replay a timed-out mutation or accept its late response", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", new EventTarget());
  let release!: (response: Response) => void;
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({ nickname: "A", nicknameVersion: 0, sessionId: "session" }),
    )
    .mockResolvedValueOnce(Response.json({ room: null }))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)));
  vi.stubGlobal("fetch", fetcher);
  const states: State[] = [];
  const client = createClient((state) => states.push(state));
  await client.start();
  const pending = client.run({ type: "create" });
  await vi.advanceTimersByTimeAsync(7999);
  expect(states.at(-1)?.busy).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(states.at(-1)?.busy).toBe(false);
  expect(states.at(-1)?.error).not.toBe("");
  await vi.advanceTimersByTimeAsync(12_000);
  expect(fetcher).toHaveBeenCalledTimes(3);
  fetcher.mockResolvedValueOnce(Response.json({ room: null }));
  await client.run({ type: "refresh" });
  const count = states.length;
  release(Response.json({ room }));
  await Promise.resolve();
  expect(states).toHaveLength(count);
  expect(states.at(-1)?.room).toBeNull();
  client.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("reconciles a timed-out rename with a new transport and no mutation replay", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("https://example.test/"));
  vi.stubGlobal("window", new EventTarget());
  const session = { nickname: "A", nicknameVersion: 0, sessionId: "session" };
  const signals: AbortSignal[] = [];
  const requests: unknown[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      requests.push(JSON.parse(init.body as string));
      if (signals.length === 3) return new Promise<Response>(() => {});
      return Promise.resolve(
        Response.json(
          signals.length === 1
            ? session
            : signals.length === 2
              ? { room: null }
              : { ...session, nickname: "B", nicknameVersion: 1 },
        ),
      );
    }),
  );
  const states: State[] = [];
  const client = createClient((state) => states.push(state));
  await client.start();
  const pending = client.run({ type: "rename", nickname: "B" });
  await vi.advanceTimersByTimeAsync(8000);
  await pending;
  expect(signals).toHaveLength(4);
  expect(signals[2].aborted).toBe(true);
  expect(signals[3].aborted).toBe(false);
  expect(signals[3]).not.toBe(signals[2]);
  expect(requests.slice(2)).toEqual([
    { type: "rename", sessionId: "session", nickname: "B", nicknameVersion: 0 },
    { type: "resume" },
  ]);
  expect(states.at(-1)?.session?.nickname).toBe("B");
  expect(states.at(-1)?.busy).toBe(false);
  client.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("forwards cancellation to a stalled transport and removes its deadline", async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let transport!: AbortSignal;
  vi.stubGlobal(
    "fetch",
    vi.fn((_path: string, init: RequestInit) => {
      transport = init.signal as AbortSignal;
      return new Promise<Response>(() => {});
    }),
  );
  const pending = post("/api/session", {}, controller.signal).catch((error: unknown) => error);
  expect(transport).not.toBe(controller.signal);
  controller.abort();
  expect(transport.aborted).toBe(true);
  expect(await pending).toBe(controller.signal.reason);
  expect(vi.getTimerCount()).toBe(0);
  const fetcher = vi.mocked(fetch);
  await expect(post("/api/session", {}, controller.signal)).rejects.toBe(controller.signal.reason);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("preserves HTTP statuses and exposes the original 503 JSON without changing the response", async () => {
  vi.useFakeTimers();
  const signal = new AbortController().signal;
  for (const status of [401, 403, 409, 500, 503]) {
    const response = Response.json({ error: "capacity" }, { status, headers: { "x-test": "yes" } });
    const json = response.json;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => response),
    );
    const result = await post("/api/session", {}, signal).catch((error: unknown) => error);
    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("Expected an HTTP response");
    expect(result.status).toBe(status);
    expect(result.headers.get("x-test")).toBe("yes");
    expect(response.json).toBe(json);
    if (status === 503) expect(result).not.toBe(response);
    else expect(result).toBe(response);
    expect(await result.json()).toEqual({ error: "capacity" });
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps a 503 response when its JSON is malformed", async () => {
  const response = new Response("{", { status: 503 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response),
  );
  const result = await post("/api/room", {}, new AbortController().signal).catch(
    (error: unknown) => error,
  );
  expect(result).toBeInstanceOf(Response);
  if (!(result instanceof Response)) throw new Error("Expected an HTTP response");
  expect(result.status).toBe(503);
  await expect(result.json()).rejects.toThrow();
});

it.each(["deadline", "cancel"] as const)(
  "bounds a stalled 503 body on %s without modifying the response",
  async (ending) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let transport!: AbortSignal;
    const response = new Response(new ReadableStream<Uint8Array>({}), { status: 503 });
    const json = response.json;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_path: string, init: RequestInit) => {
        transport = init.signal as AbortSignal;
        return response;
      }),
    );
    const pending = post("/api/room", {}, controller.signal).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1);
    if (ending === "deadline") await vi.advanceTimersByTimeAsync(7999);
    else controller.abort();
    const result = await pending;
    expect(transport.aborted).toBe(true);
    expect(response.json).toBe(json);
    if (ending === "cancel") expect(result).toBe(controller.signal.reason);
    else {
      expect(controller.signal.aborted).toBe(false);
      expect(result).toBeInstanceOf(Response);
      if (!(result instanceof Response)) throw new Error("Expected an HTTP response");
      expect(result.status).toBe(503);
      await expect(result.json()).rejects.toThrow();
    }
    expect(vi.getTimerCount()).toBe(0);
  },
);

it("keeps the shorter rematch deadline for a stalled transport", async () => {
  vi.useFakeTimers();
  let transport!: AbortSignal;
  const fetcher = vi.fn((_path: string, init: RequestInit) => {
    transport = init.signal as AbortSignal;
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal("fetch", fetcher);
  const show = vi.fn();
  const rematch = createRematch(
    room.roomId,
    {
      send: (choice, signal) => post("/api/room", { choice }, signal),
      show,
      start: vi.fn(),
      unauthorized: vi.fn(),
      leave: vi.fn(),
    },
    { status: "open", mode: "deathmatch", deadline: Date.now() + 60_000 },
  );
  const pending = rematch.respond("accept");
  await vi.advanceTimersByTimeAsync(3999);
  expect(show.mock.lastCall?.[1]).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(transport.aborted).toBe(true);
  expect(show.mock.lastCall?.[0].status).toBe("unavailable");
  expect(show.mock.lastCall?.[1]).toBe(false);
  expect(fetcher).toHaveBeenCalledOnce();
  rematch.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not limit the human passkey wait between HTTP requests", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("location", new URL("http://localhost:8787/"));
  vi.stubGlobal("window", new EventTarget());
  class PublicKey {
    static parseCreationOptionsFromJSON(options: unknown) {
      return options;
    }
    static parseRequestOptionsFromJSON(options: unknown) {
      return options;
    }
    toJSON() {
      return { type: "public-key" };
    }
  }
  vi.stubGlobal("PublicKeyCredential", PublicKey);
  let finish!: (credential: PublicKey) => void;
  vi.stubGlobal("navigator", {
    credentials: {
      create: () => new Promise<PublicKey>((resolve) => (finish = resolve)),
      get: async () => new PublicKey(),
    },
  });
  const session = { nickname: "A", nicknameVersion: 0, sessionId: "old" };
  const replies = [
    session,
    { room: null },
    { challenge: "challenge" },
    { ...session, sessionId: "new", registered: true },
    { room: null },
  ];
  const fetcher = vi.fn(async () => Response.json(replies.shift()));
  vi.stubGlobal("fetch", fetcher);
  const states: State[] = [];
  const client = createClient((state) => states.push(state));
  await client.start();
  const pending = client.run({ type: "registerPasskey" });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(states.at(-1)?.busy).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(3);
  finish(new PublicKey());
  await pending;
  expect(states.at(-1)?.session?.sessionId).toBe("new");
  expect(states.at(-1)?.busy).toBe(false);
  client.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it("ends passkey foreground work before the session refresh starts", async () => {
  vi.stubGlobal("location", new URL("http://localhost:8787/"));
  vi.stubGlobal("window", new EventTarget());
  class PublicKey {
    static parseCreationOptionsFromJSON(options: unknown) {
      return options;
    }
    static parseRequestOptionsFromJSON(options: unknown) {
      return options;
    }
    toJSON() {
      return { type: "public-key" };
    }
  }
  vi.stubGlobal("PublicKeyCredential", PublicKey);
  vi.stubGlobal("navigator", {
    credentials: { create: async () => new PublicKey(), get: async () => new PublicKey() },
  });
  const session = { nickname: "A", nicknameVersion: 0, sessionId: "old" };
  const replies = [
    session,
    { room: null },
    { challenge: "challenge" },
    { ...session, sessionId: "new", registered: true },
    { room: null },
  ];
  const signals: AbortSignal[] = [];
  const states: State[] = [];
  let beforeRefresh: { session: string | undefined; busy: boolean }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_path: string, init: RequestInit) => {
      signals.push(init.signal as AbortSignal);
      if (signals.length === 5) {
        beforeRefresh = states.map((state) => ({
          session: state.session?.sessionId,
          busy: state.busy,
        }));
      }
      return Response.json(replies.shift());
    }),
  );
  const client = createClient((state) => states.push(state));
  await client.start();
  await client.run({ type: "registerPasskey" });
  expect(beforeRefresh.slice(-3)).toEqual([
    { session: "new", busy: true },
    { session: "new", busy: false },
    { session: "new", busy: true },
  ]);
  expect(signals[2]).toBe(signals[3]);
  expect(signals[4]).not.toBe(signals[3]);
  client.dispose();
});

it("does not retry an operation when a snapshot observer disposes the channel", () => {
  let disposeOnSnapshot = false;
  const channel = createBoardChannel((state) => {
    if (disposeOnSnapshot && state.connection === "connected") channel.dispose();
  });
  const first = new Socket();
  channel.attach(first);
  first.message({ type: "snapshot", snapshot, generation: 1 });
  expect(channel.confirm(input)).toBe(true);
  first.close();
  const second = new Socket();
  channel.attach(second);
  disposeOnSnapshot = true;
  second.message({ type: "snapshot", snapshot, generation: 2 });
  expect(channel.state.connection).toBe("disposed");
  expect(second.send).not.toHaveBeenCalled();
});
