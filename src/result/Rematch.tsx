import { createEffect, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import { modeLabels } from "../modes";
import type { RematchView } from "./rematch-state";

export type RematchProps = {
  view: RematchView;
  busy: boolean;
  error: string;
  onAccept: () => void;
  onDecline: () => void;
  onRefresh: () => void;
  onLobby: () => void;
};

export function Rematch(props: RematchProps) {
  const timeNow = () => (props.view.elapsedDeadline === undefined ? Date.now() : performance.now());
  const deadline = () =>
    props.view.deadline === null ? null : (props.view.elapsedDeadline ?? props.view.deadline);
  const [now, setNow] = createSignal(timeNow());
  const active = () =>
    !props.view.recheck && props.view.status !== "closed" && props.view.status !== "expired";
  const showsDeadline = () => active() && props.view.deadline !== null;
  const seconds = () => {
    const end = deadline();
    return end === null ? null : Math.max(0, Math.ceil((end - now()) / 1000));
  };
  const mayDecline = () => active() && props.view.status !== "checking";
  const mayAcceptAt = (time: number) => {
    const end = deadline();
    return (
      (props.view.status === "open" || props.view.status === "offered") &&
      end !== null &&
      end > time
    );
  };

  createEffect(() => {
    if (!showsDeadline()) return;
    const end = deadline();
    if (end === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const time = timeNow();
      setNow(time);
      const remaining = end - time;
      if (remaining > 0) timer = setTimeout(tick, Math.ceil(remaining % 1000 || 1000));
    };
    tick();
    onCleanup(() => clearTimeout(timer));
  });

  return (
    <section class="rematch" aria-label="再戦">
      <h2>再戦</h2>
      <p role="status">
        <Switch>
          <Match when={props.view.returning}>
            再戦が成立していなければ、確認後にロビーへ戻ります。
          </Match>
          <Match when={props.view.status === "checking"}>再戦の状況を確認しています。</Match>
          <Match when={props.view.status === "open"}>再戦を希望できます。</Match>
          <Match when={props.view.status === "offered"}>相手が再戦を希望しています。</Match>
          <Match when={props.view.status === "waiting"}>相手の同意待ちです。</Match>
          <Match when={props.view.status === "closed"}>再戦の受付は終了しました。</Match>
          <Match when={props.view.status === "expired"}>再戦の期限が切れました。</Match>
          <Match when={props.view.status === "capacity"}>
            再戦の受付枠が不足しています。状況を更新して再試行できます。
          </Match>
          <Match when={props.view.status === "unavailable"}>
            再戦の状況を確認できませんでした。状況を更新してください。
          </Match>
        </Switch>
      </p>
      <Show when={props.view.mode}>{(mode) => <p>対局形式：{modeLabels[mode()]}</p>}</Show>
      <Show when={showsDeadline()}>
        <p aria-live="off">残り{seconds()}秒（目安）</p>
        <Show when={seconds() === 0}>
          <p role="status">受付が終了した可能性があります。状況を更新してください。</p>
        </Show>
      </Show>
      <Show when={mayDecline()}>
        <p>双方が同意すると、同じ形式で再戦を始めます。</p>
      </Show>
      <Show when={active()}>
        <p>ロビーに戻ると再戦を辞退します。</p>
      </Show>
      <Show
        when={
          (props.view.status === "open" || props.view.status === "offered") &&
          props.view.deadline === null
        }
      >
        <p>期限を確認できません。状況を更新してください。</p>
      </Show>
      <Show when={props.error}>
        <p role="alert">{props.error}</p>
      </Show>
      <div class="rematch-actions">
        <Show when={active() && (props.view.status === "open" || props.view.status === "offered")}>
          <button
            class="primary"
            type="button"
            disabled={props.busy || !mayAcceptAt(now())}
            onClick={() => {
              if (!props.busy && mayAcceptAt(timeNow())) props.onAccept();
            }}
          >
            {props.view.status === "offered" ? "再戦を受ける" : "再戦する"}
          </button>
        </Show>
        <Show when={mayDecline()}>
          <button
            type="button"
            disabled={props.busy}
            onClick={() => {
              if (!props.busy && mayDecline()) props.onDecline();
            }}
          >
            辞退する
          </button>
        </Show>
        <Show when={active() || props.view.recheck}>
          <button type="button" disabled={props.busy} onClick={() => props.onRefresh()}>
            状況を更新
          </button>
        </Show>
        <button
          type="button"
          disabled={props.busy || props.view.returning}
          onClick={() => {
            if (!props.busy && !props.view.returning) props.onLobby();
          }}
        >
          ロビーに戻る
        </button>
      </div>
    </section>
  );
}
