import { For, Show } from "solid-js";
import { modeLabels } from "../modes";
import { summarize, type StatisticsRecord, type StatisticsState } from "./statistics";

function number(value: number) {
  return value.toLocaleString("ja-JP", { maximumFractionDigits: 2 });
}

function RecordDetails(props: { record: StatisticsRecord }) {
  const summary = () => summarize(props.record);
  const hasScores = () => props.record.scoredGames > 0;
  return (
    <dl class="statistics-fields">
      <dt>対戦数</dt>
      <dd>{number(summary().games)}回</dd>
      <dt>勝敗・引き分け</dt>
      <dd>
        {number(props.record.wins)}勝 {number(props.record.losses)}敗 {number(props.record.draws)}分
      </dd>
      <dt>勝率</dt>
      <dd>{summary().winRate === null ? "未対戦" : `${number(summary().winRate!)}%`}</dd>
      <dt>最高連勝</dt>
      <dd>{number(props.record.bestStreak)}連勝</dd>
      <dt>収支などを記録した対戦数</dt>
      <dd>{number(props.record.scoredGames)}回</dd>
      <dt>平均得点収支</dt>
      <dd>
        {summary().averagePoints === null ? "データなし" : `${number(summary().averagePoints!)}点`}
      </dd>
      <dt>飛ばし</dt>
      <dd>{hasScores() ? `${number(props.record.knockouts)}回` : "データなし"}</dd>
      <dt>飛び</dt>
      <dd>{hasScores() ? `${number(props.record.busts)}回` : "データなし"}</dd>
    </dl>
  );
}

export function Statistics(props: {
  state: StatisticsState;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="statistics-heading">
      <h2 id="statistics-heading">自分の戦績</h2>
      <Show when={props.state.status === "loading"}>
        <p role="status">戦績を読み込んでいます。</p>
      </Show>
      <Show when={props.state.status === "error" ? props.state.message : ""}>
        {(message) => (
          <div>
            <p class="lobby-error" role="alert">
              {message()}
            </p>
            <button type="button" onClick={props.onRetry}>
              再試行
            </button>
          </div>
        )}
      </Show>
      <Show when={props.state.status === "ready" ? props.state.data : null}>
        {(data) => (
          <>
            <Show when={data().overall.scoredGames < summarize(data().overall).games}>
              <p class="lobby-hint">
                平均収支、飛ばし・飛び回数、モード別は記録のある対戦のみです。
              </p>
            </Show>
            <section class="statistics-record" aria-labelledby="statistics-overall">
              <h3 id="statistics-overall">通算</h3>
              <RecordDetails record={data().overall} />
            </section>
            <div class="statistics-modes">
              <h3>モード別</h3>
              <For
                each={
                  [
                    { key: "deathmatch", label: modeLabels.deathmatch },
                    { key: "east", label: modeLabels.east },
                    { key: "half", label: modeLabels.half },
                  ] as const
                }
              >
                {(mode) => (
                  <section class="statistics-record" aria-label={mode.label}>
                    <h4>{mode.label}</h4>
                    <Show when={summarize(data()[mode.key]).games > 0} fallback={<p>データなし</p>}>
                      <RecordDetails record={data()[mode.key]} />
                    </Show>
                  </section>
                )}
              </For>
            </div>
          </>
        )}
      </Show>
      <button type="button" onClick={props.onClose}>
        閉じる
      </button>
    </section>
  );
}
