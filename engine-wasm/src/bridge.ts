// This module handles secret state and must only be imported by the server.
const HEADER_BYTES = 51;
const MATCH_HEADER_BYTES = 63;
const MAX_ACTIONS = 64;
const MAX_OUTPUT_BYTES = 16 * 1024;
const UNUSED = 255;
const decoder = new TextDecoder("utf-8", { fatal: true });

export type Position = 0 | 1;
export type ReplayAction = { seat: Position } & (
  | { kind: "tsumo" | "ron" | "pass" }
  | { kind: "discard" | "riichi"; tile: number }
  | { kind: "chi" | "pon"; tiles: readonly [number, number] }
  | { kind: "open_kan"; tiles: readonly [number, number, number] }
  | { kind: "closed_kan"; tiles: readonly [number, number, number, number] }
  | { kind: "added_kan"; tile: number; pon: number }
);
export type Mode = "deathmatch" | "east" | "half";
export type Progress =
  | { kind: "next"; dealer: Position; handNumber: number; honba: number }
  | { kind: "finished"; winner: Position | null; reason: "bankruptcy" | "scheduled" };
export type Replay = {
  match?: { mode: Mode; handNumber: number; declarations?: readonly [boolean, boolean] };
  order: readonly number[];
  dealer: Position;
  points: readonly [number, number];
  deposits: number;
  honba: number;
  actions: readonly ReplayAction[];
};

type Player = {
  concealed: number[];
  drawn: number | null;
  river: { tile: number; claimed: boolean }[];
  melds: { kind: "chi" | "pon" | "open_kan" | "closed_kan" | "added_kan"; tiles: number[] }[];
  riichi: "single" | "double" | null;
};
export type Scoring = {
  payment: number;
  deposits: number;
  shape:
    | { kind: "standard"; pair: number; melds: number[][]; winning: "pair" | number }
    | { kind: "seven_pairs"; pairs: number[]; winning_pair: number };
} & (
  | { kind: "normal"; yaku: string[]; han: number }
  | { kind: "yakuman"; yakuman: string[]; multiplier: number }
);
export type Win = {
  kind: "win";
  winner: Position;
  method: "tsumo" | "ron";
  tile: number;
  scoring: Scoring;
};
export type Chombo = {
  kind: "chombo";
  offender: Position;
  reason: "invalid_tsumo" | "invalid_ron" | "noten_riichi" | "invalid_call" | "invalid_kan";
  payment: number;
};
export type RoundState = {
  progress?: Progress;
  points: [number, number];
  deposits: number;
  wall_remaining: number;
  inventory_valid: boolean;
  players: [Player, Player];
} & (
  | {
      status: "ongoing";
      phase:
        | { kind: "discard"; seat: Position; forbidden: boolean[] }
        | { kind: "response"; discarder: Position; tile: number; riichi_pending: boolean }
        | { kind: "rob_kan"; declarer: Position; tile: number; pon: number };
    }
  | { status: "draw_pending"; phase: { kind: "ended"; outcome: { kind: "exhaustive_draw" } } }
  | {
      status: "draw_settled";
      phase: {
        kind: "ended";
        outcome: {
          kind: "draw";
          declared: [boolean, boolean];
          offenders: Position[];
          delta: [number, number];
        };
      };
    }
  | { status: "win_settled"; phase: { kind: "ended"; outcome: Win } }
  | { status: "chombo"; phase: { kind: "ended"; outcome: Chombo } }
);
type ReplayResult = RoundState | { status: "error"; error: string; action_index?: number };
export type FinalBalances = { points: [number, number]; bankrupt: Position | null };
type FinalizationResult = FinalBalances | { status: "error"; error: string };

function integer(value: number, min: number, max: number, name: string) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${name}`);
  }
  return value;
}

export function encodeRequest(request: Replay) {
  if (
    !request ||
    !Array.isArray(request.order) ||
    request.order.length !== 36 ||
    !Array.isArray(request.points) ||
    request.points.length !== 2 ||
    !Array.isArray(request.actions) ||
    request.actions.length > MAX_ACTIONS
  ) {
    throw new TypeError("Invalid replay request shape");
  }
  const actions: readonly ReplayAction[] = request.actions;
  const hasKan = actions.some(
    ({ kind }) => kind === "open_kan" || kind === "closed_kan" || kind === "added_kan",
  );
  const match = request.match;
  const header = match ? MATCH_HEADER_BYTES : HEADER_BYTES;
  const width = match || hasKan ? 6 : 4;
  const bytes = new Uint8Array(header + width * actions.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = match ? 3 : hasKan ? 2 : 1;
  for (let i = 0; i < 36; i++) bytes[i + 1] = integer(request.order[i], 0, 255, "tile ID");
  bytes[37] = integer(request.dealer, 0, 1, "dealer");
  for (let i = 0; i < 2; i++) {
    view.setInt32(38 + 4 * i, integer(request.points[i], -2147483648, 2147483647, "points"), true);
  }
  view.setUint16(46, integer(request.deposits, 0, 65535, "deposits"), true);
  if (match) {
    const mode = ["deathmatch", "east", "half"].indexOf(match.mode);
    if (mode < 0) throw new TypeError("Invalid mode");
    view.setUint32(48, integer(request.honba, 0, 0xffffffff, "honba"), true);
    bytes[52] = mode;
    view.setBigUint64(
      53,
      BigInt(integer(match.handNumber, 1, Number.MAX_SAFE_INTEGER, "hand number")),
      true,
    );
    const answers = match.declarations;
    if (
      answers !== undefined &&
      (!Array.isArray(answers) ||
        answers.length !== 2 ||
        typeof answers[0] !== "boolean" ||
        typeof answers[1] !== "boolean")
    )
      throw new TypeError("Invalid declarations");
    bytes[61] = answers ? Number(answers[0]) + 2 * Number(answers[1]) : UNUSED;
  } else {
    view.setUint16(48, integer(request.honba, 0, 65535, "honba"), true);
  }
  bytes[header - 1] = request.actions.length;
  const kinds = {
    discard: 0,
    riichi: 1,
    tsumo: 2,
    ron: 3,
    pass: 4,
    chi: 5,
    pon: 6,
    open_kan: 7,
    closed_kan: 8,
    added_kan: 9,
  };
  bytes.fill(UNUSED, header);
  for (const [i, action] of actions.entries()) {
    if (!action || typeof action.kind !== "string" || !Object.hasOwn(kinds, action.kind))
      throw new TypeError("Invalid action kind");
    const offset = header + width * i;
    bytes[offset] = integer(action.seat, 0, 1, "seat");
    bytes[offset + 1] = kinds[action.kind];
    if (action.kind === "discard" || action.kind === "riichi" || action.kind === "added_kan") {
      bytes[offset + 2] = integer(action.tile, 0, 255, "tile ID");
      if (action.kind === "added_kan") bytes[offset + 3] = integer(action.pon, 0, 3, "pon index");
    } else if (
      action.kind === "chi" ||
      action.kind === "pon" ||
      action.kind === "open_kan" ||
      action.kind === "closed_kan"
    ) {
      const count = action.kind === "open_kan" ? 3 : action.kind === "closed_kan" ? 4 : 2;
      if (!Array.isArray(action.tiles) || action.tiles.length !== count)
        throw new TypeError("Invalid selected tiles");
      for (let j = 0; j < count; j++)
        bytes[offset + 2 + j] = integer(action.tiles[j], 0, 255, "tile ID");
    }
  }
  return bytes;
}

export function createRoundEngine(module: WebAssembly.Module) {
  if (!(module instanceof WebAssembly.Module)) throw new TypeError("Expected a WebAssembly.Module");
  let active: { input: Uint8Array; output: Uint8Array; written: number } | null = null;
  let poisoned = false;
  const instance = new WebAssembly.Instance(module, {
    chinitsu_host: {
      read_word(offset: number) {
        if (!active || offset < 0 || offset % 4 !== 0 || offset >= active.input.length) {
          throw new RangeError("Invalid Wasm input offset");
        }
        let word = 0;
        for (let i = 0; i < 4 && offset + i < active.input.length; i++) {
          word |= active.input[offset + i] << (8 * i);
        }
        return word >>> 0;
      },
      write_word(offset: number, word: number, len: number) {
        if (
          !active ||
          offset !== active.written ||
          len < 1 ||
          len > 4 ||
          offset + len > active.output.length
        ) {
          throw new RangeError("Invalid Wasm output");
        }
        for (let i = 0; i < len; i++) active.output[offset + i] = (word >>> (8 * i)) & 255;
        active.written += len;
      },
    },
  });
  const run = instance.exports.chinitsu_run;
  if (typeof run !== "function") throw new TypeError("Missing Wasm replay export");
  const exchange = <T>(input: Uint8Array, callWasm: (length: number) => number): T => {
    if (
      !(input instanceof Uint8Array) ||
      input.length > 0xffffffff ||
      (typeof SharedArrayBuffer !== "undefined" && input.buffer instanceof SharedArrayBuffer)
    ) {
      throw new TypeError("Expected non-shared bytes");
    }
    if (active) throw new Error("Reentrant Wasm call");
    if (poisoned) throw new Error("Wasm instance failed; create a new instance");
    const call = { input, output: new Uint8Array(MAX_OUTPUT_BYTES), written: 0 };
    active = call;
    try {
      const len = callWasm(input.length);
      if (len !== call.written) throw new Error("Incomplete Wasm output");
      return JSON.parse(decoder.decode(call.output.subarray(0, len)));
    } catch (error) {
      poisoned = true;
      throw error;
    } finally {
      active = null;
    }
  };
  const runBytes = (input: Uint8Array): ReplayResult => exchange(input, (length) => run(length));
  const finalize = (points: readonly [number, number], deposits: number): FinalBalances => {
    if (!Array.isArray(points) || points.length !== 2) throw new TypeError("Invalid points");
    const input = new Uint8Array(10);
    const view = new DataView(input.buffer);
    for (let i = 0; i < 2; i++) {
      view.setInt32(4 * i, integer(points[i], -2147483648, 2147483647, "points"), true);
    }
    view.setUint16(8, integer(deposits, 0, 65535, "deposits"), true);
    const finalizeWasm = instance.exports.chinitsu_finalize;
    if (typeof finalizeWasm !== "function") throw new TypeError("Missing Wasm finalization export");
    const result = exchange<FinalizationResult>(input, (length) => finalizeWasm(length));
    if ("status" in result) throw new RangeError(`Invalid finalization: ${result.error}`);
    return result;
  };
  return { run: (request: Replay) => runBytes(encodeRequest(request)), runBytes, finalize };
}
