import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Result } from "./Result";
import type { FinishedMatch } from "./protocol";

const finished: FinishedMatch = {
  seat: "B",
  status: "pending",
  result: {
    kind: "surrender",
    loser: "B",
    at: 100_000,
    points: { A: 132_000, B: 68_000 },
    wins: { A: 2, B: 1 },
    chombos: { A: 0, B: 1 },
    durationMs: 3_726_000,
  },
};

function render(value: FinishedMatch) {
  return renderToString(() => (
    <Result finished={value} busy={false} error="" onRefresh={() => {}} onLobby={() => {}} />
  )).replace(/<!--.*?-->/g, "");
}

it("両者の勝敗理由・点数・収支・和了とチョンボ・時間を表示し、反映待ちは次戦を保留する", () => {
  const html = render(finished);
  for (const text of [
    "あなたの負け",
    "あなたが降参しました",
    "132,000点",
    "68,000点",
    "+32,000点",
    "-32,000点",
    "和了",
    "チョンボ",
    "2回",
    "1回",
    "1時間2分6秒",
    "戦績への反映待ち",
    "状況を更新",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("ロビーに戻る");
});

it("反映後はロビーに戻れ、引き分けは得点差だけで勝敗を決めない", () => {
  const html = render({
    ...finished,
    status: "recorded",
    result: { ...finished.result, kind: "settled", loser: null },
  });
  expect(html).toContain("引き分け");
  expect(html).toContain("ロビーに戻る");
  expect(html).not.toContain("状況を更新");
  expect(html).not.toContain("あなたの負け");
});

it("敗者がない降参結果を引き分けや相手の降参と決めつけない", () => {
  const html = render({
    ...finished,
    result: { ...finished.result, loser: null },
  });
  expect(html).toContain("勝敗を確認できません");
  expect(html).toContain("降参により対戦が終了しました");
  expect(html).not.toContain("引き分け");
});

it("T19 四槓子で飛び終了した最終局は雀頭だけでなく、暗槓4組の実牌も表示する", () => {
  const melds = ([2, 3, 4, 6] as const).map((rank) => ({
    kind: "closedKan" as const,
    tiles: [rank, rank, rank, rank],
  }));
  const points = { A: 292000, B: -92000 };
  const html = render({
    ...finished,
    result: {
      ...finished.result,
      kind: "settled",
      points,
      wins: { A: 1, B: 0 },
      chombos: { A: 0, B: 0 },
    },
    settlement: {
      matchId: "match",
      handId: "hand",
      version: 5,
      decision: null,
      lastOperationId: null,
      reserveMs: { A: 40000, B: 40000 },
      board: {
        seat: "B",
        dealer: "A",
        honba: 0,
        deposits: 0,
        wallRemaining: 5,
        players: {
          A: { points: points.A, handCount: 2, riichi: null, river: [], melds },
          B: { points: points.B, handCount: 13, riichi: null, river: [], melds: [] },
        },
        status: "win_settled",
        hands: { A: [8, 8], B: [1, 1, 1, 1, 5, 5, 5, 5, 7, 7, 7, 7, 8] },
        outcome: {
          kind: "win",
          winner: "A",
          method: "tsumo",
          rank: 8,
          delta: { A: 192000, B: -192000 },
          scoring: {
            kind: "yakuman",
            yakuman: ["suukantsu", "all_green", "four_concealed_triplets_single_wait"],
            multiplier: 4,
            payment: 192000,
            depositPoints: 0,
            shape: {
              kind: "standard",
              pair: 8,
              melds: melds.map(({ tiles }) => tiles.slice(0, 3)),
              winning: "pair",
            },
          },
        },
      },
    },
  });
  expect(html).toContain("四槓子・緑一色・四暗刻単騎 / 役満4倍");
  const kans = html.match(/role="group" aria-label="暗槓">[\s\S]*?<\/div>/g) ?? [];
  expect(kans).toHaveLength(4);
  for (const kan of kans) expect(kan.match(/role="img"/g)).toHaveLength(4);
});

it("切断理由と各席の勝敗を表示する", () => {
  const html = render({
    ...finished,
    status: "recorded",
    result: { ...finished.result, kind: "disconnect", loser: "A" },
  });
  expect(html).toContain("あなたの勝ち");
  expect(html).toContain("相手の切断");
});
