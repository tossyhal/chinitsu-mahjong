import { For, Match, Show, Switch } from "solid-js";
import { Melds, ReadonlyTile } from "./BoardTiles";
import type { BoardSnapshot, Seat } from "./protocol";

const yakuNames: Record<string, string> = {
  riichi: "リーチ",
  ippatsu: "一発",
  menzen_tsumo: "門前清自摸和",
  pinfu: "平和",
  iipeikou: "一盃口",
  tanyao: "断么九",
  rinshan: "嶺上開花",
  haitei: "海底摸月",
  houtei: "河底撈魚",
  double_riichi: "ダブルリーチ",
  chiitoitsu: "七対子",
  toitoi: "対々和",
  sanankou: "三暗刻",
  sankantsu: "三槓子",
  ittsu: "一気通貫",
  ryanpeikou: "二盃口",
  junchan: "純全帯么九",
  chinitsu: "清一色",
  heavenly_hand: "天和",
  earthly_hand: "地和",
  four_concealed_triplets: "四暗刻",
  suukantsu: "四槓子",
  all_green: "緑一色",
  nine_gates: "九蓮宝燈",
  four_concealed_triplets_single_wait: "四暗刻単騎",
  pure_nine_gates: "純正九蓮宝燈",
};
const chomboNames = {
  invalid_tsumo: "誤ツモ",
  invalid_ron: "誤ロン",
  noten_riichi: "ノーテンリーチ",
  invalid_call: "誤鳴き",
  invalid_kan: "誤槓",
} as const;

export function Settlement(props: { snapshot: BoardSnapshot }) {
  const board = () => props.snapshot.board;
  const seatName = (seat: Seat) => (seat === board().seat ? "自分" : "相手");
  const settled = () => {
    const current = board();
    return current.status === "win_settled" ||
      current.status === "chombo" ||
      current.status === "draw_settled"
      ? current
      : undefined;
  };
  return (
    <Switch>
      <Match when={board().status === "draw_pending"}>
        <section class="board-result" aria-live="polite">
          <h2>流局・精算保留</h2>
          <p>両者の申告後に精算します。</p>
        </section>
      </Match>
      <Match when={settled()} keyed>
        {(result) => {
          const outcome = result.outcome;
          return (
            <section class="board-result" aria-label="局の精算" aria-live="polite">
              <h2>
                {outcome.kind === "win"
                  ? `${seatName(outcome.winner)}の${outcome.method === "tsumo" ? "ツモ" : "ロン"}`
                  : outcome.kind === "chombo"
                    ? `${seatName(outcome.offender)}のチョンボ`
                    : outcome.offenders.length > 0
                      ? "流局・虚偽申告によるチョンボ"
                      : "流局"}
              </h2>
              <Show
                when={outcome.kind === "win"}
                fallback={
                  outcome.kind === "chombo" ? (
                    <p>
                      {chomboNames[outcome.reason]}・支払い{" "}
                      {outcome.payment.toLocaleString("ja-JP")}点
                    </p>
                  ) : null
                }
              >
                {outcome.kind === "win" && (
                  <>
                    <p>
                      和了牌{" "}
                      <span class="board-result-tile">
                        <ReadonlyTile rank={outcome.rank} />
                      </span>
                    </p>
                    <p>
                      {outcome.scoring.kind === "normal"
                        ? `${outcome.scoring.yaku.map((name) => yakuNames[name] ?? name).join("・")} / ${outcome.scoring.han}翻`
                        : `${outcome.scoring.yakuman.map((name) => yakuNames[name] ?? name).join("・")} / 役満${outcome.scoring.multiplier}倍`}
                    </p>
                    <p>
                      支払い {outcome.scoring.payment.toLocaleString("ja-JP")}点・供託受取{" "}
                      {outcome.scoring.depositPoints.toLocaleString("ja-JP")}点
                    </p>
                  </>
                )}
              </Show>
              <Show when={outcome.kind === "draw"}>
                {outcome.kind === "draw" && (
                  <>
                    <p>
                      申告：自分 {outcome.declared[result.seat] ? "聴牌" : "ノーテン"} / 相手{" "}
                      {outcome.declared[result.seat === "A" ? "B" : "A"] ? "聴牌" : "ノーテン"}
                    </p>
                    <Show when={outcome.offenders.length > 0}>
                      <p>虚偽申告：{outcome.offenders.map(seatName).join("・")}</p>
                    </Show>
                  </>
                )}
              </Show>
              <p>
                局開始からの増減：自分 {outcome.delta[result.seat] > 0 ? "+" : ""}
                {outcome.delta[result.seat].toLocaleString("ja-JP")}点 / 相手{" "}
                {outcome.delta[result.seat === "A" ? "B" : "A"] > 0 ? "+" : ""}
                {outcome.delta[result.seat === "A" ? "B" : "A"].toLocaleString("ja-JP")}点
              </p>
              <For each={[result.seat === "A" ? "B" : "A", result.seat] as Seat[]}>
                {(seat) => (
                  <div class="board-revealed">
                    <span class="board-caption">{seatName(seat)}の手牌</span>
                    <div class="board-tile-row">
                      <For each={result.hands[seat]}>{(rank) => <ReadonlyTile rank={rank} />}</For>
                    </div>
                    <Melds melds={result.players[seat].melds} />
                  </div>
                )}
              </For>
            </section>
          );
        }}
      </Match>
    </Switch>
  );
}
