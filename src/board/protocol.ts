export type Seat = "A" | "B";
export type Rank = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;

type Player = {
  points: number;
  handCount: number;
  riichi: "single" | "double" | null;
  river: readonly { rank: Rank; claimed: boolean }[];
  melds: readonly {
    kind: "chi" | "pon" | "openKan" | "closedKan" | "addedKan";
    tiles: readonly Rank[];
  }[];
};

type Shape =
  | { kind: "seven_pairs"; pairs: readonly Rank[]; winningPair: number }
  | {
      kind: "standard";
      pair: Rank;
      melds: readonly (readonly Rank[])[];
      winning: "pair" | number;
    };

type Score = {
  payment: number;
  depositPoints: number;
  shape: Shape;
} & (
  | { kind: "normal"; yaku: readonly string[]; han: number }
  | { kind: "yakuman"; yakuman: readonly string[]; multiplier: number }
);

type CommonBoard = {
  seat: Seat;
  dealer: Seat;
  honba: number;
  deposits: number;
  wallRemaining: number;
  players: Readonly<Record<Seat, Player>>;
};
type Hand = {
  concealed: readonly { rank: Rank; id: string }[];
  drawn: { rank: Rank; id: string } | null;
};
type Delta = Readonly<Record<Seat, number>>;

export type BoardView = CommonBoard &
  (
    | {
        status: "ongoing";
        hand: Hand;
        phase:
          | { kind: "discard"; seat: Seat }
          | { kind: "response"; discarder: Seat; rank: Rank; riichiPending: boolean }
          | { kind: "robKan"; declarer: Seat; rank: Rank; ponId: string };
      }
    | { status: "draw_pending"; hand: Hand }
    | {
        status: "draw_settled";
        hands: Readonly<Record<Seat, readonly Rank[]>>;
        outcome: {
          kind: "draw";
          declared: Readonly<Record<Seat, boolean>>;
          offenders: readonly Seat[];
          delta: Delta;
        };
      }
    | {
        status: "win_settled";
        hands: Readonly<Record<Seat, readonly Rank[]>>;
        outcome: {
          kind: "win";
          winner: Seat;
          method: "ron" | "tsumo";
          rank: Rank;
          scoring: Score;
          delta: Delta;
        };
      }
    | {
        status: "chombo";
        hands: Readonly<Record<Seat, readonly Rank[]>>;
        outcome: {
          kind: "chombo";
          offender: Seat;
          reason: "invalid_tsumo" | "invalid_ron" | "noten_riichi" | "invalid_call" | "invalid_kan";
          payment: number;
          delta: Delta;
        };
      }
  );

type Decision = {
  receiptId: number;
  openedAt: number;
  deadline: number;
  seat: Seat;
} & (
  | { phase: "response" | "discard" | "afterCall" | "lastDiscard" | "robKan" }
  | { phase: "declaration"; submitted: boolean }
  | {
      phase: "interval";
      submitted: boolean;
      drawOfferedBy: Seat | null;
      canOfferDraw: boolean;
      canAcceptDraw: boolean;
    }
);

export type BoardSnapshot = {
  matchId: string;
  handId: string;
  version: number;
  board: BoardView;
  decision: Decision | null;
  reserveMs: Readonly<Record<Seat, number>>;
  lastOperationId: string | null;
} & (
  | { mode: "deathmatch" | "east" | "half"; handNumber: number }
  // 移行前の仮盤面には両方ない。流局申告と局間には必須。
  | { mode?: undefined; handNumber?: undefined }
);

type ActionType =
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

export type SurrenderInput = Pick<BoardSnapshot, "matchId" | "handId" | "version">;

export type ConfirmedInput = {
  matchId: string;
  handId: string;
  version: number;
  receiptId: number;
  operationId: string;
  action: { type: ActionType } | { type: "addedKan"; ponId: string };
  tileIds: readonly string[];
};
