import { BASIC_MS, DECLARATION_MS, INTERVAL_MS, MAX_RESERVE_MS } from "./deadlines.ts";
import { countRound, type Hand } from "./hand-model.ts";

export const FORMAT = 2;
export const RULES = "0.11";

// 旧形式で存在したのはデスマッチ初局だけ。精算済みなら山を復元せず結果から移行する。
function upgradeFirstHand(hand: Hand) {
  if (hand.match !== undefined) throw new Error("Unexpected match data");
  hand.match = { mode: "deathmatch", handNumber: 1, wins: { A: 0, B: 0 }, chombos: { A: 0, B: 0 } };
  if (hand.kind !== "settled") return;
  const { result } = hand;
  if (result.progress || result.status === "draw_settled")
    throw new Error("Unexpected progression");
  hand.match = countRound(hand.match, result);
  const loser = result.points.findIndex((p) => p < 0);
  if (loser !== -1) {
    result.progress = { kind: "finished", reason: "bankruptcy", winner: loser === 0 ? 1 : 0 };
    return;
  }
  const dealer = hand.dealer === "A" ? 0 : 1;
  const won = result.phase.outcome;
  const rotate = won.kind === "win" && won.winner !== dealer;
  result.progress = {
    kind: "next",
    dealer: rotate ? (dealer === 0 ? 1 : 0) : dealer,
    handNumber: rotate ? 2 : 1,
    honba: rotate ? 0 : hand.honba + Number(won.kind === "win"),
  };
}

// 休眠復帰時に時計を進める前の照合。局面の再生と操作権の検査は HandFlow が行う。
function consistent(hand: Hand) {
  const { clock, version, handId, accepted } = hand;
  const { connections, decision, lastReceiptId } = clock;
  if (
    !Number.isSafeInteger(version) ||
    version < 0 ||
    (hand.startedAt !== undefined && !Number.isSafeInteger(hand.startedAt)) ||
    typeof handId !== "string" ||
    typeof clock.matchId !== "string" ||
    !Number.isSafeInteger(lastReceiptId) ||
    lastReceiptId < 0 ||
    !["deathmatch", "east", "half"].includes(hand.match.mode) ||
    !Number.isSafeInteger(hand.match.handNumber) ||
    hand.match.handNumber < 1 ||
    !Array.isArray(accepted) ||
    accepted.length > version + 4 ||
    !accepted.every(
      (r) =>
        r.matchId === clock.matchId &&
        r.handId === handId &&
        (r.seat === "A" || r.seat === "B") &&
        Number.isSafeInteger(r.version) &&
        r.version >= 0 &&
        (r.version < version ||
          (r.version === version &&
            r.receiptId === lastReceiptId &&
            (hand.kind === "draw_pending"
              ? ["tenpai", "noten"].includes(r.action.type)
              : hand.kind === "settled" &&
                ["nextHand", "offerDraw", "acceptDraw"].includes(r.action.type)))) &&
        Number.isSafeInteger(r.receiptId) &&
        r.receiptId > 0 &&
        r.receiptId <= lastReceiptId &&
        typeof r.operationId === "string",
    )
  )
    return false;
  for (const seat of ["A", "B"] as const) {
    const { generation, disconnectedAt, failedResume, resumePending } = connections[seat];
    if (
      !Number.isSafeInteger(hand.match.wins[seat]) ||
      hand.match.wins[seat] < 0 ||
      !Number.isSafeInteger(hand.match.chombos[seat]) ||
      hand.match.chombos[seat] < 0 ||
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      (disconnectedAt !== null && !Number.isSafeInteger(disconnectedAt)) ||
      (failedResume !== undefined && (failedResume !== true || disconnectedAt === null)) ||
      (resumePending !== undefined &&
        (disconnectedAt !== null ||
          generation === 0 ||
          (resumePending !== true &&
            (!resumePending ||
              typeof resumePending !== "object" ||
              Object.keys(resumePending).join(",") !== "disconnectedAt" ||
              !Number.isSafeInteger(resumePending.disconnectedAt) ||
              resumePending.disconnectedAt < 0 ||
              connections[seat === "A" ? "B" : "A"].disconnectedAt === null)))) ||
      !Number.isSafeInteger(clock.reserveMs[seat]) ||
      clock.reserveMs[seat] < 0 ||
      clock.reserveMs[seat] > MAX_RESERVE_MS
    )
      return false;
  }
  if (hand.pendingPresence !== undefined) {
    const pending = hand.pendingPresence;
    if (
      !pending ||
      !Number.isSafeInteger(pending.at) ||
      pending.at < 0 ||
      (hand.startedAt !== undefined && pending.at < hand.startedAt) ||
      clock.result
    )
      return false;
    if (pending.kind === "close") {
      if (
        Object.keys(pending).sort().join(",") !== "at,generation,kind,seat" ||
        (pending.seat !== "A" && pending.seat !== "B") ||
        !Number.isSafeInteger(pending.generation) ||
        connections[pending.seat].generation !== pending.generation ||
        connections[pending.seat].disconnectedAt !== null ||
        connections[pending.seat].resumePending ||
        connections[pending.seat === "A" ? "B" : "A"].disconnectedAt === null ||
        pending.at - connections[pending.seat === "A" ? "B" : "A"].disconnectedAt! < 60_000
      )
        return false;
    } else if (pending.kind === "alarm") {
      const disconnected = [connections.A, connections.B].filter((c) => c.disconnectedAt !== null);
      const connected = [connections.A, connections.B].filter((c) => c.disconnectedAt === null);
      if (
        Object.keys(pending).sort().join(",") !== "at,kind" ||
        disconnected.length !== 1 ||
        connected.length !== 1 ||
        connected[0].resumePending ||
        pending.at !== disconnected[0].disconnectedAt! + 60_000
      )
        return false;
    } else return false;
  }
  if (clock.result) {
    const end = clock.result;
    if (decision || !Number.isSafeInteger(end.at) || end.at < hand.startedAt) return false;
    if (end.kind === "settled") {
      if (hand.kind !== "settled") return false;
    } else if (end.kind === "invalid") {
      if (end.reason !== "bothMissing" && end.reason !== "serviceFailure") return false;
    } else if (
      (end.kind !== "surrender" && end.kind !== "disconnect") ||
      (end.loser !== "A" && end.loser !== "B")
    )
      return false;
  }
  if (decision !== null) {
    const { pending, phase, deadline, openedAt } = decision;
    const seat = pending[0];
    if (
      clock.handId !== handId ||
      decision.handId !== handId ||
      decision.version !== version ||
      decision.receiptId !== lastReceiptId ||
      lastReceiptId === 0 ||
      !Array.isArray(pending) ||
      (seat !== "A" && seat !== "B") ||
      !Number.isSafeInteger(openedAt) ||
      !Number.isSafeInteger(deadline)
    )
      return false;
    if (phase === "declaration" || phase === "interval") {
      if (
        hand.kind !== (phase === "declaration" ? "draw_pending" : "settled") ||
        (pending.length !== 1 && !(pending.length === 2 && seat === "A" && pending[1] === "B")) ||
        deadline !== openedAt + (phase === "declaration" ? DECLARATION_MS : INTERVAL_MS)
      )
        return false;
      if (
        phase === "interval" &&
        (["A", "B"] as const).some(
          (s) =>
            pending.includes(s) ===
            accepted.some((r) => r.seat === s && r.action.type === "nextHand"),
        )
      )
        return false;
    } else if (
      hand.kind !== "playing" ||
      pending.length !== 1 ||
      deadline !== openedAt + BASIC_MS + clock.reserveMs[seat]
    )
      return false;
  }
  switch (hand.kind) {
    case "playing":
    case "draw_pending":
      return (
        clock.result === null &&
        (version === 0 || clock.handId === handId) &&
        Array.isArray(hand.tileIds) &&
        Array.isArray(hand.replay.actions) &&
        hand.replay.actions.length === version
      );
    case "settled": {
      const progress = hand.result.progress;
      const agreed = accepted.some((r) => r.action.type === "acceptDraw");
      if (
        !progress ||
        hand.settlementId !== handId ||
        !["win_settled", "chombo", "draw_settled"].includes(hand.result.status)
      )
        return false;
      if (
        agreed &&
        (hand.match.mode !== "deathmatch" ||
          progress.kind !== "next" ||
          !accepted.some((r) => r.action.type === "offerDraw"))
      )
        return false;
      if ((progress.kind === "finished" || agreed) !== (clock.result?.kind === "settled"))
        return false;
      if (
        hand.result.points.some((p) => p < 0) !==
        (progress.kind === "finished" && progress.reason === "bankruptcy")
      )
        return false;
      if (progress.kind === "finished") {
        const [a, b] = hand.result.points;
        if (progress.winner !== (a === b ? null : a > b ? 0 : 1)) return false;
        if (progress.reason === "bankruptcy") return true;
        const { mode, handNumber } = hand.match;
        return (
          progress.reason === "scheduled" &&
          ((mode === "east" && handNumber === 2) || (mode === "half" && handNumber === 4)) &&
          hand.result.status !== "chombo" &&
          (hand.result.status !== "draw_settled" ||
            hand.result.phase.outcome.offenders.length === 0)
        );
      }
      return (
        progress.kind === "next" &&
        Number.isSafeInteger(progress.handNumber) &&
        progress.handNumber > 0 &&
        Number.isSafeInteger(progress.honba) &&
        progress.honba >= 0 &&
        (progress.dealer === 0 || progress.dealer === 1)
      );
    }
    case "cancelled":
      return !!clock.result && Array.isArray(hand.points);
    default:
      return false;
  }
}

export function readHandSnapshot(row: Record<string, unknown>): Hand {
  if (
    (row.format !== FORMAT && row.format !== 1) ||
    row.rules !== RULES ||
    typeof row.snapshot !== "string"
  )
    throw new Error("Unsupported hand snapshot");
  try {
    const hand: Hand = JSON.parse(row.snapshot);
    if (row.format === 1) upgradeFirstHand(hand);
    if (consistent(hand)) return hand;
  } catch {
    // JSON の構文エラーには山や履歴の一部が含まれ得る。
  }
  throw new Error("Invalid hand snapshot");
}
