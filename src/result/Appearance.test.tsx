import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Result } from "./Result";
import type { FinishedMatch } from "./protocol";

it("最終成績は参加者と項目を表し、狭い画面用の項目名を各数値に付ける", () => {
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
  const html = renderToString(() => (
    <Result finished={finished} busy={false} error="" onRefresh={() => {}} onLobby={() => {}} />
  )).replace(/<!--.*?-->/g, "");
  expect(html).toContain("<caption>最終成績</caption>");
  expect(html).toContain('role="table"');
  expect(html).toContain('<th scope="row" role="rowheader">自分</th>');
  expect(html).toContain('<th scope="row" role="rowheader">相手</th>');
  for (const label of ["最終点", "収支", "和了", "チョンボ"])
    expect(html.match(new RegExp(`data-label="${label}"`, "g"))).toHaveLength(2);
});
