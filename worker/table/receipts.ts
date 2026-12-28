import { adjudicate, type Clock, type Seat } from "./deadlines.ts";

type SimpleAction =
  | "draw"
  | "discard"
  | "reach"
  | "tsumo"
  | "ron"
  | "chi"
  | "pon"
  | "openKan"
  | "closedKan"
  | "pass"
  | "tenpai"
  | "noten"
  | "nextHand"
  | "offerDraw"
  | "acceptDraw";

export type Action = { type: SimpleAction } | { type: "addedKan"; ponId: string };
export type AllowedAction =
  | { type: Exclude<SimpleAction, "discard"> }
  | { type: "discard"; tileIds: readonly string[] }
  | { type: "addedKan"; ponId: string };

export type AcceptedReceipt = {
  matchId: string;
  handId: string;
  version: number;
  receiptId: number;
  operationId: string;
  seat: Seat;
  action: Action;
  tileIds: readonly string[];
};

export type ReceiptContext = {
  clock: Clock;
  version: number;
  at: number;
  connection: { seat: Seat; generation: number };
  allowedActions: readonly AllowedAction[];
  ownedTileIds: readonly string[];
  accepted: readonly AcceptedReceipt[];
};

export type ReceiptStep =
  | { kind: "accepted"; clock: Clock; receipt: AcceptedReceipt }
  | { kind: "duplicate" | "rejected" | "ended"; clock: Clock }
  | { kind: "timeout"; clock: Clock; expired: NonNullable<Clock["decision"]> };

const tileCounts: Record<Action["type"], number> = {
  draw: 0,
  discard: 1,
  reach: 1,
  tsumo: 0,
  ron: 0,
  chi: 2,
  pon: 2,
  openKan: 3,
  closedKan: 4,
  addedKan: 1,
  pass: 0,
  tenpai: 0,
  noten: 0,
  nextHand: 0,
  offerDraw: 0,
  acceptDraw: 0,
};

const phaseActions: Record<NonNullable<Clock["decision"]>["phase"], readonly Action["type"][]> = {
  response: ["draw", "ron", "chi", "pon", "openKan"],
  discard: ["discard", "reach", "tsumo", "closedKan", "addedKan"],
  afterCall: ["discard"],
  robKan: ["ron", "pass"],
  lastDiscard: ["ron", "pass"],
  declaration: ["tenpai", "noten"],
  interval: ["nextHand", "offerDraw", "acceptDraw"],
};

type Input = Omit<AcceptedReceipt, "seat">;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return (
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function id(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 256;
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function actionType(value: unknown): value is Action["type"] {
  return typeof value === "string" && Object.hasOwn(tileCounts, value);
}

function action(value: unknown): Action | null {
  if (!object(value) || !actionType(value.type)) return null;
  if (value.type === "addedKan") {
    return hasKeys(value, ["type", "ponId"]) && id(value.ponId)
      ? { type: "addedKan", ponId: value.ponId }
      : null;
  }
  return hasKeys(value, ["type"]) ? { type: value.type } : null;
}

function parse(input: unknown): Input | null {
  if (
    !object(input) ||
    !hasKeys(input, [
      "matchId",
      "handId",
      "version",
      "receiptId",
      "operationId",
      "action",
      "tileIds",
    ]) ||
    !id(input.matchId) ||
    !id(input.handId) ||
    !integer(input.version, 0) ||
    !integer(input.receiptId, 1) ||
    !id(input.operationId)
  )
    return null;
  const selected = action(input.action);
  const tiles = input.tileIds;
  if (
    !selected ||
    !Array.isArray(tiles) ||
    tiles.length !== tileCounts[selected.type] ||
    !tiles.every(id) ||
    new Set(tiles).size !== tiles.length
  )
    return null;
  return {
    matchId: input.matchId,
    handId: input.handId,
    version: input.version,
    receiptId: input.receiptId,
    operationId: input.operationId,
    action: selected,
    tileIds: [...tiles].sort(),
  };
}

function sameAction(a: Action, b: Action): boolean {
  return (
    a.type === b.type && (a.type !== "addedKan" || (b.type === "addedKan" && a.ponId === b.ponId))
  );
}

function sameInput(previous: AcceptedReceipt, input: Input): boolean {
  return (
    previous.matchId === input.matchId &&
    previous.handId === input.handId &&
    previous.version === input.version &&
    previous.receiptId === input.receiptId &&
    sameAction(previous.action, input.action) &&
    previous.tileIds.length === input.tileIds.length &&
    previous.tileIds.every((tile, index) => tile === input.tileIds[index])
  );
}

/**
 * 卓は入口時刻と認証済み接続、公開条件による操作権、本人の実牌IDを渡す。
 * discard の tileIds は公開条件による制限を適用した本人のIDであり、合法形の候補ではない。
 * accepted は確定済み記録。同じ操作IDの旧受付からの付け替えを防ぐ間も保持する。
 * 戻り値は卓内の未保存候補であり、そのまま通信に出さない。卓は受付を直列に扱い、
 * ルール裁定・時計・記録を一括保存してから通知する。duplicate は本人向け最新状態を返す。
 * timeout/ended は元入力を処理していないので先に処理する。
 */
export function acceptAction(context: ReceiptContext, input: unknown): ReceiptStep {
  const { clock, at, connection } = context;
  const rejected = { kind: "rejected", clock } as const;
  const due = adjudicate(clock, at, { type: "alarm" });
  if (due.kind === "timeout") return due;
  if (due.kind === "ended") return { kind: "ended", clock: due.clock };

  const { seat, generation } = connection;
  if (seat !== "A" && seat !== "B") return rejected;
  const current = clock.connections[seat];
  if (current.generation !== generation || current.disconnectedAt !== null) return rejected;
  // 降参は判断の対象席に限らない。期限で自動進行した局面には持ち越さない。
  if (
    object(input) &&
    hasKeys(input, ["type", "matchId", "handId", "version"]) &&
    input.type === "surrender" &&
    input.matchId === clock.matchId &&
    clock.handId !== null &&
    input.handId === clock.handId &&
    input.version === context.version
  ) {
    const step = adjudicate(clock, at, {
      type: "surrender",
      matchId: clock.matchId,
      seat,
      generation,
    });
    return step.kind === "ended" ? { kind: "ended", clock: step.clock } : rejected;
  }
  const request = parse(input);
  if (!request || request.matchId !== clock.matchId) return rejected;

  const previous = context.accepted.find(
    (entry) => entry.seat === seat && entry.operationId === request.operationId,
  );
  if (previous) return { kind: sameInput(previous, request) ? "duplicate" : "rejected", clock };

  const decision = clock.decision;
  if (
    clock.result ||
    !decision ||
    !decision.pending.includes(seat) ||
    request.handId !== decision.handId ||
    request.receiptId !== decision.receiptId ||
    request.version !== decision.version ||
    !phaseActions[decision.phase].includes(request.action.type)
  )
    return rejected;

  const permission = context.allowedActions.find((allowed) => sameAction(allowed, request.action));
  if (
    !permission ||
    (request.action.type === "discard" &&
      (permission.type !== "discard" || !permission.tileIds.includes(request.tileIds[0]))) ||
    !request.tileIds.every((tile) => context.ownedTileIds.includes(tile))
  )
    return rejected;

  const step = adjudicate(clock, at, {
    type: "confirm",
    matchId: request.matchId,
    handId: request.handId,
    receiptId: request.receiptId,
    version: request.version,
    seat,
    generation,
  });
  if (step.kind !== "accepted") return rejected;
  // 提案は次局への準備完了ではない。受付と元の期限を残す。
  return {
    kind: "accepted",
    clock: request.action.type === "offerDraw" ? clock : step.clock,
    receipt: { ...request, seat },
  };
}
