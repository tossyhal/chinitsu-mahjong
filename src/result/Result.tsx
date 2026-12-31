import { createComputed, createSignal, For, Show } from "solid-js";
import type { Seat } from "../board/protocol";
import { Settlement } from "../board/Settlement";
import { AccountDeletionForm } from "../lobby/AccountDeletionForm";
import type { FinishedMatch } from "./protocol";
import { Rematch, type RematchProps } from "./Rematch";
import "../board/board.css";
import "../lobby/lobby.css";
import "./result.css";

type ResultDeletion = {
  session: { nickname: string; registered?: boolean; sessionId: string };
  passkeysAvailable: boolean;
  onConfirm: () => void;
};

type ResultProps = {
  finished: FinishedMatch;
  busy: boolean;
  error: string;
  onRefresh: () => void;
  onLobby: () => void;
  deletion?: ResultDeletion;
  rematch?: RematchProps;
};

export type ResultDeletionContext = Pick<ResultProps, "finished" | "deletion" | "busy" | "error">;

type DeletionSnapshot = {
  key: string;
  finished: FinishedMatch;
  session: ResultDeletion["session"] | undefined;
};
type DeletionAction =
  | { phase: "idle" }
  | { phase: "confirm"; key: object }
  | { phase: "sent"; key: object; error: string; sawBusy: boolean };
export type ResultDeletionState = {
  revision: number;
  snapshot: DeletionSnapshot | null;
  action: DeletionAction;
};
type DeletionEvent =
  | { type: "sync" }
  | { type: "open"; revision: number }
  | { type: "confirm" | "cancel"; revision: number; key: object }
  | { type: "failed"; key: object };

export const initialResultDeletion: ResultDeletionState = {
  revision: 0,
  snapshot: null,
  action: { phase: "idle" },
};

function deletionSnapshot(context: ResultDeletionContext): DeletionSnapshot {
  const { finished, deletion, busy, error } = context;
  const session = deletion?.session;
  return {
    key: JSON.stringify([
      finished.status,
      finished.seat,
      finished.result,
      finished.settlement?.matchId,
      session?.sessionId,
      session?.nickname,
      session?.registered,
      deletion?.passkeysAvailable,
      busy,
      error,
    ]),
    finished,
    session,
  };
}

export function resultDeletionTransition(
  previous: ResultDeletionState,
  event: DeletionEvent,
  context: ResultDeletionContext,
): { state: ResultDeletionState; effect?: { key: object } } {
  const snapshot = deletionSnapshot(context);
  const changed =
    !previous.snapshot ||
    snapshot.key !== previous.snapshot.key ||
    snapshot.finished !== previous.snapshot.finished ||
    snapshot.session !== previous.snapshot.session;
  let action = previous.action;
  if (changed && action.phase === "confirm") action = { phase: "idle" };
  if (action.phase === "sent") {
    if (context.busy && !action.sawBusy) action = { ...action, sawBusy: true };
    else if (
      !context.busy &&
      (action.sawBusy || (context.error !== "" && context.error !== action.error))
    )
      action = { phase: "idle" };
  }
  const state = {
    revision: previous.revision + Number(changed),
    snapshot,
    action,
  };
  if (event.type === "sync") return { state };
  if (event.type === "failed") {
    return state.action.phase === "sent" && state.action.key === event.key
      ? { state: { ...state, action: { phase: "idle" } } }
      : { state };
  }
  if (
    event.revision !== state.revision ||
    context.finished.status !== "pending" ||
    !context.deletion ||
    context.busy
  )
    return { state };
  if (event.type === "open") {
    return state.action.phase === "idle"
      ? { state: { ...state, action: { phase: "confirm", key: {} } } }
      : { state };
  }
  if (state.action.phase !== "confirm" || state.action.key !== event.key) return { state };
  if (event.type === "cancel") return { state: { ...state, action: { phase: "idle" } } };
  if (context.deletion.session.registered && !context.deletion.passkeysAvailable) return { state };
  return {
    state: {
      ...state,
      action: {
        phase: "sent",
        key: event.key,
        error: context.error,
        sawBusy: false,
      },
    },
    effect: { key: event.key },
  };
}

function duration(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours ? `${hours}時間` : ""}${hours || minutes ? `${minutes}分` : ""}${seconds % 60}秒`;
}

export function Result(props: ResultProps) {
  const [deletionState, setDeletionState] = createSignal(initialResultDeletion);
  const [localError, setLocalError] = createSignal<{ revision: number; message: string } | null>(
    null,
  );
  const deletionContext = (): ResultDeletionContext => ({
    finished: props.finished,
    deletion: props.deletion,
    busy: props.busy,
    error: props.error,
  });
  createComputed(() => {
    const context = deletionContext();
    setDeletionState(
      (previous) => resultDeletionTransition(previous, { type: "sync" }, context).state,
    );
  });
  const confirmation = () => {
    const action = deletionState().action;
    return action.phase === "confirm" ? action : null;
  };
  const error = () => {
    const local = localError();
    return (
      props.error || (local && local.revision === deletionState().revision ? local.message : "")
    );
  };
  function dispatch(event: DeletionEvent) {
    const context = deletionContext();
    const next = resultDeletionTransition(deletionState(), event, context);
    setDeletionState(next.state);
    if (event.type === "open" && next.state.action.phase === "confirm") setLocalError(null);
    if (!next.effect) return;
    const { key } = next.effect;
    try {
      context.deletion?.onConfirm();
    } catch {
      const failed = resultDeletionTransition(
        deletionState(),
        { type: "failed", key },
        deletionContext(),
      );
      setDeletionState(failed.state);
      setLocalError({
        revision: next.state.revision,
        message: "申請を開始できませんでした。もう一度お試しください。",
      });
    }
  }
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
      <section class="result-summary" aria-label="勝敗" aria-live="polite">
        <h2>{outcome()}</h2>
        <p>{reason()}</p>
        <p>所要時間 {duration(result().durationMs)}</p>
      </section>
      <table class="result-table" role="table">
        <caption>最終成績</caption>
        <thead role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader">
              参加者
            </th>
            <th scope="col" role="columnheader">
              最終点
            </th>
            <th scope="col" role="columnheader">
              収支
            </th>
            <th scope="col" role="columnheader">
              和了
            </th>
            <th scope="col" role="columnheader">
              チョンボ
            </th>
          </tr>
        </thead>
        <tbody role="rowgroup">
          <For each={[seat(), other()]}>
            {(player) => (
              <tr role="row">
                <th scope="row" role="rowheader">
                  {player === seat() ? "自分" : "相手"}
                </th>
                <td role="cell" data-label="最終点">
                  {result().points[player].toLocaleString("ja-JP")}点
                </td>
                <td role="cell" data-label="収支">
                  {delta(result().points[player])}
                </td>
                <td role="cell" data-label="和了">
                  {result().wins[player]}回
                </td>
                <td role="cell" data-label="チョンボ">
                  {result().chombos[player]}回
                </td>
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
          <Show
            when={props.rematch}
            fallback={
              <section class="result-followup">
                <p>戦績に反映しました。ロビーから新しい部屋を作れます。</p>
                <button type="button" onClick={props.onLobby}>
                  ロビーに戻る
                </button>
              </section>
            }
          >
            {(rematch) => (
              <>
                <p>戦績に反映しました。</p>
                <Rematch {...rematch()} />
              </>
            )}
          </Show>
        }
      >
        <section class="result-followup" aria-live="polite">
          <p>戦績への反映待ちです。反映が完了するまで次の対戦を始められません。</p>
          <Show when={error()}>
            <p role="alert">{error()}</p>
          </Show>
          <button
            type="button"
            disabled={props.busy || deletionState().action.phase !== "idle"}
            onClick={() => {
              if (
                !props.busy &&
                props.finished.status === "pending" &&
                deletionState().action.phase === "idle"
              )
                props.onRefresh();
            }}
          >
            {props.busy ? "確認中" : "状況を更新"}
          </button>
          <Show when={props.deletion}>
            {(deletion) => (
              <Show when={deletionState().revision} keyed>
                {(revision) => (
                  <Show
                    when={confirmation()}
                    keyed
                    fallback={
                      <>
                        <button
                          type="button"
                          disabled={props.busy || deletionState().action.phase !== "idle"}
                          onClick={() => dispatch({ type: "open", revision })}
                        >
                          アカウントの削除を申請
                        </button>
                        <Show when={deletionState().action.phase === "sent"}>
                          <p role="status">削除の申請結果を確認しています。</p>
                        </Show>
                      </>
                    }
                  >
                    {(current) => (
                      <AccountDeletionForm
                        nickname={deletion().session.nickname}
                        registered={deletion().session.registered === true}
                        passkeysAvailable={deletion().passkeysAvailable}
                        disabled={props.busy}
                        pending
                        onConfirm={() => dispatch({ type: "confirm", revision, key: current.key })}
                        onCancel={() => dispatch({ type: "cancel", revision, key: current.key })}
                      />
                    )}
                  </Show>
                )}
              </Show>
            )}
          </Show>
        </section>
      </Show>
    </main>
  );
}
