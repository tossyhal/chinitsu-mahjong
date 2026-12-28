import { For, Show } from "solid-js";
import type { Seat } from "../board/protocol";
import { Settlement } from "../board/Board";
import type { FinishedMatch } from "./protocol";
import "./result.css";

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours ? `${hours}時間` : ""}${hours || minutes ? `${minutes}分` : ""}${seconds % 60}秒`;
}

export function Result(props: {
  finished: FinishedMatch;
  busy: boolean;
  error: string;
  onRefresh: () => void;
  onLobby: () => void;
}) {
  const result = () => props.finished.result;
  const seat = () => props.finished.seat;
  const other = (): Seat => (seat() === "A" ? "B" : "A");
  const outcome = () => {
    const current = result();
    if (current.loser === null)
      return current.kind === "settled" ? "引き分け" : "勝敗を確認できません";
    return current.loser === seat() ? "あなたの負け" : "あなたの勝ち";
  };
  const reason = () => {
    const current = result();
    if (current.kind === "settled") {
      if (current.loser === null)
        return props.finished.settlement?.mode === "deathmatch"
          ? "双方の合意により引き分けで終了しました。"
          : "対戦が終了しました。";
      return "局の精算により対戦が終了しました。";
    }
    const who = current.loser === null ? null : current.loser === seat() ? "あなた" : "相手";
    if (!who)
      return current.kind === "surrender"
        ? "降参により対戦が終了しました。"
        : "切断により対戦が終了しました。";
    return current.kind === "surrender"
      ? `${who}が降参しました。`
      : `${who}の切断により対戦が終了しました。`;
  };
  const delta = (points: number) => {
    const change = points - 100_000;
    return `${change > 0 ? "+" : ""}${change.toLocaleString("ja-JP")}点`;
  };
  return (
    <main class="match-result">
      <h1>対戦結果</h1>
      <section aria-label="勝敗" aria-live="polite">
        <h2>{outcome()}</h2>
        <p>{reason()}</p>
        <p>所要時間 {duration(result().durationMs)}</p>
      </section>
      <table>
        <caption>最終成績</caption>
        <thead>
          <tr>
            <th scope="col">参加者</th>
            <th scope="col">最終点</th>
            <th scope="col">収支</th>
            <th scope="col">和了</th>
            <th scope="col">チョンボ</th>
          </tr>
        </thead>
        <tbody>
          <For each={[seat(), other()]}>
            {(player) => (
              <tr>
                <th scope="row">{player === seat() ? "自分" : "相手"}</th>
                <td>{result().points[player].toLocaleString("ja-JP")}点</td>
                <td>{delta(result().points[player])}</td>
                <td>{result().wins[player]}回</td>
                <td>{result().chombos[player]}回</td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <Show when={props.finished.settlement}>
        {(snapshot) => <Settlement snapshot={snapshot()} />}
      </Show>
      <Show
        when={props.finished.status === "pending"}
        fallback={
          <section>
            <p>戦績に反映しました。ロビーから新しい部屋を作れます。</p>
            <button type="button" onClick={props.onLobby}>
              ロビーに戻る
            </button>
          </section>
        }
      >
        <section aria-live="polite">
          <p>戦績への反映待ちです。反映が完了するまで次の対戦を始められません。</p>
          <Show when={props.error}>
            <p role="alert">{props.error}</p>
          </Show>
          <button type="button" disabled={props.busy} onClick={props.onRefresh}>
            {props.busy ? "確認中" : "状況を更新"}
          </button>
        </section>
      </Show>
    </main>
  );
}
