import type { Position, RoundState, Scoring } from "../../engine-wasm/src/bridge.ts";
import type { Seat } from "./deadlines.ts";

type Context = { dealer: Seat; honba: number; tileIds: readonly string[] | null };
type Player = RoundState["players"][number];
const ranks = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

function check(valid: boolean): asserts valid {
  if (!valid) throw new TypeError("Invalid seat view input");
}

function integer(value: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  check(Number.isSafeInteger(value) && value >= min && value <= max);
  return value;
}

function seatOf(position: Position): Seat {
  return integer(position, 0, 1) === 0 ? "A" : "B";
}

function rank(id: number) {
  return ranks[Math.floor(integer(id, 0, 35) / 4)];
}

function checkInventory(state: RoundState) {
  check(
    state.inventory_valid === true && Array.isArray(state.players) && state.players.length === 2,
  );
  const used = new Set<number>();
  function count(id: number) {
    integer(id, 0, 35);
    check(!used.has(id));
    used.add(id);
  }
  for (const [index, player] of state.players.entries()) {
    check(
      Array.isArray(player.concealed) && Array.isArray(player.melds) && Array.isArray(player.river),
    );
    for (const id of player.concealed) count(id);
    if (player.drawn !== null) count(player.drawn);
    for (const meld of player.melds) {
      const isKan =
        meld.kind === "open_kan" || meld.kind === "closed_kan" || meld.kind === "added_kan";
      check(Array.isArray(meld.tiles) && meld.tiles.length === (isKan ? 4 : 3));
      if (isKan) check(meld.tiles.every((tile) => rank(tile) === rank(meld.tiles[0])));
      for (const id of meld.tiles) count(id);
    }
    // 鳴かれた牌は相手の面子の先頭に移り、河には履歴だけが残る。
    const calls = state.players[1 - index].melds.filter((meld) => meld.kind !== "closed_kan");
    let claimed = 0;
    for (const discard of player.river) {
      if (discard.claimed) check(calls[claimed++]?.tiles[0] === discard.tile);
      else count(discard.tile);
    }
    check(claimed === calls.length);
  }
  check(used.size + integer(state.wall_remaining, 0, 10) === 36);
}

const publicMeld = {
  chi: "chi",
  pon: "pon",
  open_kan: "openKan",
  closed_kan: "closedKan",
  added_kan: "addedKan",
} as const;

function publicPlayer(player: Player, points: number) {
  const { riichi } = player;
  check(riichi === null || riichi === "single" || riichi === "double");
  return {
    points: integer(points, -2147483648, 2147483647),
    handCount: player.concealed.length + Number(player.drawn !== null),
    riichi,
    river: player.river.map(({ tile, claimed }) => {
      check(typeof claimed === "boolean");
      return { rank: rank(tile), claimed };
    }),
    melds: player.melds.map(({ kind, tiles }) => {
      check(Object.hasOwn(publicMeld, kind));
      return { kind: publicMeld[kind], tiles: tiles.map(rank).sort() };
    }),
  };
}

function privateHand(player: Player, tileIds: readonly string[]) {
  const tile = (id: number) => ({ rank: rank(id), id: tileIds[id] });
  return {
    concealed: player.concealed.map(tile).sort((a, b) => a.rank - b.rank || (a.id < b.id ? -1 : 1)),
    drawn: player.drawn === null ? null : tile(player.drawn),
  };
}

function publicPhase({ phase, players }: Extract<RoundState, { status: "ongoing" }>) {
  if (phase.kind === "discard") return { kind: phase.kind, seat: seatOf(phase.seat) };
  if (phase.kind === "rob_kan") {
    const declarer = seatOf(phase.declarer);
    const player = players[phase.declarer];
    const pon = player.melds[integer(phase.pon, 0, 3)];
    check(pon?.kind === "pon" && rank(pon.tiles[0]) === rank(phase.tile));
    check(player.drawn === phase.tile || player.concealed.includes(phase.tile));
    return { kind: "robKan" as const, declarer, rank: rank(phase.tile), ponId: String(phase.pon) };
  }
  check(phase.kind === "response" && typeof phase.riichi_pending === "boolean");
  const discarder = seatOf(phase.discarder);
  const last = players[phase.discarder].river.at(-1);
  check(last?.tile === phase.tile && !last.claimed);
  return {
    kind: phase.kind,
    discarder,
    rank: rank(phase.tile),
    riichiPending: phase.riichi_pending,
  };
}

function revealedHand({ concealed, drawn }: Player) {
  const hand = concealed.map(rank);
  if (drawn !== null) hand.push(rank(drawn));
  return hand.sort();
}

// Wasmの和了形だけは実牌IDではなく、牌種と和了牌の割当添字を持つ。
function winningShape(shape: Scoring["shape"]) {
  const tile = (value: number) => ranks[integer(value, 1, 9) - 1];
  if (shape.kind === "seven_pairs") {
    check(shape.pairs.length === 7);
    return {
      kind: shape.kind,
      pairs: shape.pairs.map(tile),
      winningPair: integer(shape.winning_pair, 0, 6),
    };
  }
  check(shape.kind === "standard" && shape.melds.length === 4);
  const winning = shape.winning;
  return {
    kind: shape.kind,
    pair: tile(shape.pair),
    melds: shape.melds.map((meld) => {
      check(meld.length === 3);
      return meld.map(tile);
    }),
    winning: winning === "pair" ? ("pair" as const) : integer(winning, 0, 3),
  };
}

const yaku = [
  "riichi",
  "ippatsu",
  "menzen_tsumo",
  "pinfu",
  "iipeikou",
  "tanyao",
  "rinshan",
  "chankan",
  "haitei",
  "houtei",
  "double_riichi",
  "chiitoitsu",
  "toitoi",
  "sanankou",
  "sankantsu",
  "ittsu",
  "ryanpeikou",
  "junchan",
  "chinitsu",
] as const;
const yakuman = [
  "heavenly_hand",
  "earthly_hand",
  "four_concealed_triplets",
  "suukantsu",
  "all_green",
  "nine_gates",
  "four_concealed_triplets_single_wait",
  "pure_nine_gates",
] as const;

function names<T extends string>(values: string[], allowed: readonly T[]) {
  check(Array.isArray(values) && values.length > 0);
  return values.map((value) => {
    const name = allowed.find((item) => value === item);
    check(name !== undefined);
    return name;
  });
}

function publicScoring(score: Scoring) {
  const common = {
    payment: integer(score.payment, 1),
    depositPoints: integer(score.deposits),
    shape: winningShape(score.shape),
  };
  if (score.kind === "normal") {
    return {
      ...common,
      kind: score.kind,
      yaku: names(score.yaku, yaku),
      han: integer(score.han, 1),
    };
  }
  check(score.kind === "yakuman");
  return {
    ...common,
    kind: score.kind,
    yakuman: names(score.yakuman, yakuman),
    multiplier: integer(score.multiplier, 1),
  };
}

function settlement(
  state: Extract<RoundState, { status: "win_settled" | "chombo" | "draw_settled" }>,
) {
  check(state.phase.kind === "ended");
  if (state.status === "draw_settled") {
    const { kind, declared, offenders, delta } = state.phase.outcome;
    check(
      kind === "draw" &&
        state.wall_remaining === 0 &&
        declared.length === 2 &&
        typeof declared[0] === "boolean" &&
        typeof declared[1] === "boolean" &&
        Array.isArray(offenders) &&
        new Set(offenders).size === offenders.length &&
        offenders.every((index) => declared[index]) &&
        delta.length === 2,
    );
    return {
      status: state.status,
      outcome: {
        kind,
        declared: { A: declared[0], B: declared[1] },
        offenders: offenders.map(seatOf),
        delta: { A: integer(delta[0], -48000, 48000), B: integer(delta[1], -48000, 48000) },
      },
    };
  }
  if (state.status === "chombo") {
    const { kind, offender, reason, payment } = state.phase.outcome;
    check(
      kind === "chombo" &&
        ["invalid_tsumo", "invalid_ron", "noten_riichi", "invalid_call", "invalid_kan"].includes(
          reason,
        ),
    );
    const seat = seatOf(offender);
    integer(payment, 1);
    const gainA = seat === "A" ? -payment : payment;
    return {
      status: state.status,
      outcome: { kind, offender: seat, reason, payment, delta: { A: gainA, B: -gainA } },
    };
  }
  const { kind, winner, method, tile, scoring } = state.phase.outcome;
  check(kind === "win" && (method === "ron" || method === "tsumo"));
  const seat = seatOf(winner);
  const source =
    method === "tsumo" ? state.players[winner].drawn : state.players[1 - winner].river.at(-1)?.tile;
  check(tile === source);
  const score = publicScoring(scoring);
  // 局開始時からの増減。チョンボでは当局の供託が返却されるため罰金のみ。
  function delta(position: Position) {
    const gain = winner === position ? score.payment + score.depositPoints : -score.payment;
    return gain - (state.players[position].riichi ? 1000 : 0);
  }
  return {
    status: state.status,
    outcome: {
      kind,
      winner: seat,
      method,
      rank: rank(tile),
      scoring: score,
      delta: { A: delta(0), B: delta(1) },
    },
  };
}

export type SeatView = ReturnType<typeof seatView>;

/** 保存済みの局面と認証済みの席から、初回・更新・復帰に共通の表示情報を作る。 */
export function seatView(state: RoundState, seat: Seat, { tileIds, dealer, honba }: Context) {
  check(seat === "A" || seat === "B");
  check(dealer === "A" || dealer === "B");
  checkInventory(state);
  check(Array.isArray(state.points) && state.points.length === 2);
  if (tileIds !== null) {
    check(Array.isArray(tileIds) && tileIds.length === 36);
    const ids = new Set<string>();
    for (const id of tileIds) {
      check(typeof id === "string" && /^[0-9a-f]{32}$/i.test(id));
      ids.add(id.toLowerCase());
    }
    check(ids.size === 36);
  }
  const [a, b] = state.players;
  const common = {
    seat,
    dealer,
    honba: integer(honba, 0, 0xffffffff),
    deposits: integer(state.deposits, 0, 200),
    wallRemaining: state.wall_remaining,
    players: { A: publicPlayer(a, state.points[0]), B: publicPlayer(b, state.points[1]) },
  };
  if (state.status === "ongoing" || state.status === "draw_pending") {
    check(tileIds !== null);
    const hand = privateHand(seat === "A" ? a : b, tileIds);
    if (state.status === "draw_pending") {
      check(
        state.wall_remaining === 0 &&
          state.phase.kind === "ended" &&
          state.phase.outcome.kind === "exhaustive_draw",
      );
      return { ...common, status: state.status, hand };
    }
    return { ...common, status: state.status, hand, phase: publicPhase(state) };
  }
  check(
    state.status === "win_settled" || state.status === "chombo" || state.status === "draw_settled",
  );
  const result = settlement(state);
  return { ...common, ...result, hands: { A: revealedHand(a), B: revealedHand(b) } };
}
