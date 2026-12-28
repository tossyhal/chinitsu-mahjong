import { createComputed, createSignal, Show } from "solid-js";
import { Board } from "./Board";
import { decisionKey } from "./interaction";
import type { BoardSnapshot, ConfirmedInput, SurrenderInput } from "./protocol";
import {
  initialSurrender,
  surrenderKey,
  surrenderTransition,
  type SurrenderContext,
  type SurrenderEvent,
} from "./surrender";

export function SurrenderBoard(props: {
  snapshot: BoardSnapshot;
  connected: boolean;
  generation: number | null;
  onConfirm: (input: ConfirmedInput) => void;
  onSurrender: (input: SurrenderInput) => boolean;
}) {
  const [state, setState] = createSignal(initialSurrender);
  const [error, setError] = createSignal("");
  const context = (): SurrenderContext => ({
    matchId: props.snapshot.matchId,
    handId: props.snapshot.handId,
    version: props.snapshot.version,
    generation: props.generation,
    viewKey: JSON.stringify([
      decisionKey(props.snapshot),
      props.snapshot.board.status,
      props.snapshot.decision?.seat,
      props.snapshot.decision?.phase,
    ]),
    connected: props.connected,
  });
  let epoch = 0;
  let previous = "";
  createComputed(() => {
    const current = context();
    const identity = JSON.stringify([surrenderKey(current), current.connected]);
    if (identity !== previous) {
      previous = identity;
      epoch += 1;
    }
    setState((state) => surrenderTransition(state, { type: "sync" }, current).state);
    setError("");
  });

  function dispatch(event: SurrenderEvent, renderedEpoch: number) {
    if (epoch !== renderedEpoch) return;
    const next = surrenderTransition(state(), event, context());
    setState(next.state);
    if (!next.effect) return;
    let accepted = false;
    try {
      accepted = props.onSurrender(next.effect);
    } catch {
      accepted = false;
    }
    if (!accepted && epoch === renderedEpoch) {
      setState((state) => ({ ...state, phase: "idle" }));
      setError("降参を送信できませんでした。接続を確認してください。");
    }
  }

  return (
    <>
      <Show when={JSON.stringify([surrenderKey(context()), props.connected])} keyed>
        {(_identity) => {
          const key = surrenderKey(context());
          const renderedEpoch = epoch;
          return (
            <section
              class="board-surrender"
              aria-label="対戦の終了"
              onKeyDown={(event) => {
                if (event.key === "Escape") dispatch({ type: "cancel", key }, renderedEpoch);
              }}
            >
              <button
                type="button"
                disabled={!state().connected || state().phase === "sent"}
                aria-expanded={state().phase === "confirm"}
                onClick={() => dispatch({ type: "open", key }, renderedEpoch)}
              >
                降参
              </button>
              <Show when={state().phase === "confirm"}>
                <div class="board-surrender-confirm" role="group" aria-label="降参の確認">
                  <p>降参すると対戦に負けます。降参しますか？</p>
                  <button
                    type="button"
                    onClick={() => dispatch({ type: "cancel", key }, renderedEpoch)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() => dispatch({ type: "confirm", key }, renderedEpoch)}
                  >
                    降参を確定
                  </button>
                </div>
              </Show>
              <Show when={state().phase === "sent"}>
                <p role="status">降参を送信しました。対戦結果を待っています。</p>
              </Show>
              <Show when={error()}>
                <p role="alert">{error()}</p>
              </Show>
            </section>
          );
        }}
      </Show>
      <Show when={state().phase !== "sent"}>
        <Board snapshot={props.snapshot} connected={props.connected} onConfirm={props.onConfirm} />
      </Show>
    </>
  );
}
