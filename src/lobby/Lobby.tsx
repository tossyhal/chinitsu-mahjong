import { createComputed, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import { InputSettings } from "./InputSettings";
import {
  initialInteraction,
  previewKey,
  roomKey,
  transition,
  validNickname,
  type LobbyContext,
  type LobbyEvent,
  type ManagedPasskeyConfirmation,
} from "./interaction";
import type { GameMode, LobbyProps } from "./protocol";
import { Statistics } from "./StatisticsPanel";
import { verifyGuest } from "./turnstile";
import "./lobby.css";

export type { LobbyCommand, LobbyProps, RoomView } from "./protocol";

export function invitationUrl(origin: string, token: string): string {
  return `${origin}/#invite=${token}`;
}

const modeLabels: Record<GameMode, string> = {
  deathmatch: "デスマッチ",
  east: "東風戦",
  half: "半荘戦",
};

const modeDescriptions: Record<GameMode, string> = {
  deathmatch: "いずれかが飛ぶまで続行。降参・切断や局間の合意でも終了します。",
  east: "東1局・東2局。連荘あり、飛びで途中終了。",
  half: "東・南の全4局。連荘あり、飛びで途中終了。",
};

function Rules(props: { mode: GameMode }) {
  return (
    <div class="lobby-rules">
      <strong>{modeLabels[props.mode]}</strong>
      <span>{modeDescriptions[props.mode]}</span>
      <span>各100,000点・鳴きあり</span>
      <span>持ち時間 1回20秒＋局内40秒</span>
    </div>
  );
}

function expiresAt(value: number): string {
  return new Date(value).toLocaleString("ja-JP");
}

export function RenameForm(props: {
  nickname: string;
  invalid: boolean;
  disabled: boolean;
  onEdit: (nickname: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="rename-heading">
      <h2 id="rename-heading">名前を変更</h2>
      <form
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          props.onSave();
        }}
      >
        <label for="lobby-rename">ニックネーム</label>
        <p id="lobby-rename-hint" class="lobby-hint">
          1〜12文字。ほかの人と同じ名前も使えます。
        </p>
        <input
          id="lobby-rename"
          autocomplete="nickname"
          value={props.nickname}
          aria-invalid={props.invalid}
          aria-describedby="lobby-rename-hint lobby-rename-error"
          disabled={props.disabled}
          onInput={(event) => props.onEdit(event.currentTarget.value)}
        />
        <p id="lobby-rename-error" class="lobby-error" aria-live="polite">
          {props.invalid ? "表示できる文字を1〜12文字で入力してください。" : ""}
        </p>
        <div class="lobby-actions">
          <button type="button" disabled={props.disabled} onClick={props.onCancel}>
            取消
          </button>
          <button type="submit" disabled={props.disabled}>
            保存
          </button>
        </div>
      </form>
    </section>
  );
}

export function PasskeyConfirmationForm(props: {
  type: "registerPasskey" | "loginPasskey";
  registered: boolean;
  disabled: boolean;
  onRegisterInstead: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="passkey-heading">
      <h2 id="passkey-heading">
        {props.type === "registerPasskey" ? "パスキーを登録" : "アカウントの切り替え"}
      </h2>
      <div class="lobby-confirm" role="group" aria-label="操作の確認">
        <Switch>
          <Match when={props.type === "registerPasskey"}>
            <p>
              すべてのパスキーを失うとログインや再認証ができません。予備のパスキーも登録しておいてください。
            </p>
          </Match>
          <Match when={props.type === "loginPasskey"}>
            <p>現在のアカウントの戦績は移動・統合されません。</p>
            <Show when={!props.registered}>
              <p>パスキー未登録のゲストには戻れなくなる場合があります。</p>
            </Show>
          </Match>
        </Switch>
        <div class="lobby-actions">
          <button type="button" disabled={props.disabled} onClick={props.onCancel}>
            取消
          </button>
          <Show when={props.type === "loginPasskey" && !props.registered}>
            <button type="button" disabled={props.disabled} onClick={props.onRegisterInstead}>
              今のゲストに登録して残す
            </button>
          </Show>
          <button type="button" disabled={props.disabled} onClick={props.onConfirm}>
            {props.type === "registerPasskey" ? "登録を確定" : "了承して切り替える"}
          </button>
        </div>
      </div>
    </section>
  );
}

export function AccountDeletionForm(props: {
  nickname: string;
  registered: boolean;
  passkeysAvailable: boolean;
  disabled: boolean;
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="account-deletion-heading">
      <h2 id="account-deletion-heading">
        {props.pending ? "アカウントの削除を申請" : "アカウントを削除"}
      </h2>
      <div class="lobby-confirm" role="group" aria-label="操作の確認">
        <p>
          <strong>{props.nickname}</strong>
          {props.pending ? " のアカウントの削除を申請します。" : " のアカウントを削除します。"}
        </p>
        <Show
          when={props.pending}
          fallback={
            <p>
              本人の戦績と登録情報、セッションは削除され、アプリから復元できません。相手の集計は残ります。
            </p>
          }
        >
          <p>
            申請を受け付けるとゲーム側のパスキー登録とセッションを削除し、ログインできなくなります。戦績の反映後に本人のアカウントと戦績を削除します。アプリからは復元できません。相手の集計は残ります。
          </p>
        </Show>
        <p>
          {props.pending
            ? "端末の設定や端末・同期先に保存されたパスキーは削除されません。"
            : "端末の設定や保存済みのパスキーは削除されません。"}
        </p>
        <p>
          アプリから削除しても、事業者のバックアップにはデータが残る場合があります。Cloudflareの無料プランで復元できる期間は、アカウント用のデータベースで7日、卓の保存データで30日です。
        </p>
        <Show when={props.registered} fallback={<p>ゲストの削除にパスキーは不要です。</p>}>
          <p>
            {props.pending
              ? "登録済みのため、申請には既存のパスキーによる本人確認が必要です（再認証）。"
              : "登録済みのため、削除には既存のパスキーによる本人確認が必要です。"}
          </p>
          <Show when={!props.passkeysAvailable}>
            <p>このブラウザではパスキーによる本人確認ができません。</p>
          </Show>
        </Show>
        <div class="lobby-actions">
          <button type="button" disabled={props.disabled} onClick={props.onCancel}>
            取消
          </button>
          <button
            type="button"
            disabled={props.disabled || (props.registered && !props.passkeysAvailable)}
            onClick={props.onConfirm}
          >
            {props.pending ? "削除を申請する" : "削除を確定"}
          </button>
        </div>
      </div>
    </section>
  );
}

export function PasskeyManagementPanel(props: {
  slots: readonly number[];
  confirmation: ManagedPasskeyConfirmation | null;
  disabled: boolean;
  onAdd: () => void;
  onRemove: (slot: number) => void;
  onConfirm: (key: object) => void;
  onCancel: (key: object) => void;
  onClose: () => void;
}) {
  const blocked = () => props.disabled || props.confirmation !== null;
  return (
    <section class="lobby-section" aria-labelledby="passkey-management-heading">
      <h2 id="passkey-management-heading">パスキーの管理</h2>
      <p>登録済み {props.slots.length}本（最大8本）</p>
      <Show when={props.slots.length > 0} fallback={<p>登録済みのパスキーがありません。</p>}>
        <ul class="lobby-players" aria-label="登録済みのパスキー">
          <For each={props.slots}>
            {(slot) => (
              <li>
                <span>登録番号 {slot}</span>
                <button
                  type="button"
                  disabled={blocked() || props.slots.length <= 1}
                  onClick={() => props.onRemove(slot)}
                >
                  登録番号{slot}を削除
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <p class="lobby-hint">最後の1本は削除できません。</p>
      <div class="lobby-actions">
        <button
          type="button"
          disabled={blocked() || props.slots.length < 1 || props.slots.length >= 8}
          onClick={props.onAdd}
        >
          予備のパスキーを追加
        </button>
        <button type="button" disabled={blocked()} onClick={props.onClose}>
          閉じる
        </button>
      </div>
      <Show when={props.confirmation} keyed>
        {(confirmation) => (
          <div class="lobby-confirm" role="group" aria-label="操作の確認">
            <Show
              when={confirmation.type === "removePasskey"}
              fallback={<p>既存のパスキーで再認証してから、予備のパスキーを登録します。</p>}
            >
              <p>
                登録番号 {confirmation.type === "removePasskey" ? confirmation.slot : ""}
                をサービスから削除します。端末のパスキーは削除されません。
              </p>
              <p>残すパスキーのうち1本で再認証します。</p>
            </Show>
            <div class="lobby-actions">
              <button
                type="button"
                disabled={props.disabled}
                onClick={() => props.onCancel(confirmation.key)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={props.disabled}
                onClick={() => props.onConfirm(confirmation.key)}
              >
                {confirmation.type === "addPasskey" ? "追加を確定" : "削除を確定"}
              </button>
            </div>
          </div>
        )}
      </Show>
    </section>
  );
}

export function Lobby(props: LobbyProps) {
  const [state, setState] = createSignal(initialInteraction);
  const [nickname, setNickname] = createSignal("");
  const [code, setCode] = createSignal("");
  const [mode, setMode] = createSignal<GameMode>("deathmatch");
  const [nicknameError, setNicknameError] = createSignal("");
  const [codeError, setCodeError] = createSignal("");
  const [localError, setLocalError] = createSignal("");
  const [copyStatus, setCopyStatus] = createSignal("");
  const [checkingGuest, setCheckingGuest] = createSignal(false);
  let challenge: AbortController | undefined;
  let turnstileContainer: HTMLDivElement | undefined;
  const disabled = () => props.busy || state().pending !== null || checkingGuest();
  const context = (): LobbyContext => ({
    session: props.session,
    passkeysAvailable: props.passkeysAvailable,
    keySlots: props.keySlots,
    connected: props.connected,
    room: props.room,
    preview: props.preview,
    busy: props.busy,
    error: props.error,
    statistics: props.statistics,
  });
  const url = () =>
    props.invitation?.token && typeof location !== "undefined"
      ? invitationUrl(location.origin, props.invitation.token)
      : "";

  createComputed(() => {
    const current = context();
    const connected = props.connected;
    setState((previous) => {
      const next = transition(previous, { type: "sync" }, current).state;
      return !connected && next.confirmation && "roomKey" in next.confirmation
        ? { ...next, confirmation: null }
        : next;
    });
  });

  createComputed(() => {
    if (props.error) setLocalError("");
  });

  createComputed(() => {
    if (props.session) {
      challenge?.abort();
      challenge = undefined;
      setCheckingGuest(false);
      setNickname("");
      setNicknameError("");
    } else {
      setCode("");
      setCodeError("");
    }
  });

  onCleanup(() => {
    challenge?.abort();
    challenge = undefined;
  });

  let copyKey = "";
  createComputed(() => {
    const key = JSON.stringify([props.room?.roomId, props.invitation?.token]);
    if (key !== copyKey) {
      copyKey = key;
      setCopyStatus("");
    }
  });

  function dispatch(event: LobbyEvent, turnstileToken?: string) {
    if (event.type === "confirm" && !props.connected) return;
    const result = transition(state(), event, context());
    setState(result.state);
    if (!result.effect) return;
    setLocalError("");
    try {
      props.onCommand(result.effect, turnstileToken);
    } catch {
      setState((previous) => transition(previous, { type: "failed" }, context()).state);
      setLocalError("操作を開始できませんでした。もう一度お試しください。");
    }
  }

  function cancelGuestCheck() {
    const current = challenge;
    if (!current) return;
    challenge = undefined;
    current.abort();
    setCheckingGuest(false);
    setLocalError("安全確認を中止しました。もう一度ゲストで始められます。");
  }

  async function startGuest() {
    if (disabled() || challenge) return;
    if (!validNickname(nickname())) {
      setNicknameError("表示できる文字を1〜12文字で入力してください。");
      return;
    }
    setNicknameError("");
    setLocalError("");
    const name = nickname();
    const sitekey = props.turnstileSiteKey?.trim();
    if (!sitekey) {
      dispatch({ type: "request", command: { type: "guest", nickname: name } });
      return;
    }
    if (location.hash.startsWith("#invite=")) {
      setLocalError("招待情報を確認しています。少し待ってからもう一度お試しください。");
      return;
    }
    if (!turnstileContainer) {
      setLocalError("安全確認を開始できませんでした。画面を更新してください。");
      return;
    }
    const current = new AbortController();
    challenge = current;
    setCheckingGuest(true);
    try {
      const token = await verifyGuest(sitekey, turnstileContainer, current.signal);
      if (current.signal.aborted || props.session) return;
      if (props.busy) {
        setLocalError("通信が終わったら、もう一度ゲストで始めてください。");
        return;
      }
      challenge = undefined;
      setCheckingGuest(false);
      dispatch({ type: "request", command: { type: "guest", nickname: name } }, token);
    } catch {
      if (!current.signal.aborted)
        setLocalError("安全確認ができませんでした。接続を確認してもう一度お試しください。");
    } finally {
      if (challenge === current) {
        challenge = undefined;
        setCheckingGuest(false);
      }
    }
  }

  function openStatistics() {
    if (
      !disabled() &&
      !state().rename &&
      !state().confirmation &&
      !state().management &&
      props.session &&
      !props.room &&
      !props.preview &&
      (props.statistics.status === "closed" || props.statistics.status === "error")
    )
      props.onOpenStatistics();
  }

  const passkeyConfirmation = () => {
    const confirmation = state().confirmation;
    return confirmation?.type === "registerPasskey" || confirmation?.type === "loginPasskey"
      ? confirmation
      : null;
  };
  const managedConfirmation = (): ManagedPasskeyConfirmation | null => {
    const confirmation = state().confirmation;
    return confirmation?.type === "addPasskey" || confirmation?.type === "removePasskey"
      ? confirmation
      : null;
  };
  const deletionConfirmation = () => {
    const confirmation = state().confirmation;
    return confirmation?.type === "deleteAccount" ? confirmation : null;
  };

  async function copyInvitation() {
    const value = url();
    const key = copyKey;
    try {
      if (!value || !navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(value);
      if (value === url() && key === copyKey) setCopyStatus("招待URLをコピーしました。");
    } catch {
      if (value === url() && key === copyKey) {
        setCopyStatus("コピーできませんでした。招待URLを選択してコピーしてください。");
      }
    }
  }

  return (
    <main
      class="lobby"
      onKeyDown={(event) => {
        if (event.key === "Escape") dispatch({ type: "cancel" });
      }}
    >
      <header class="lobby-header">
        <div>
          <h1>CHINITSU</h1>
          <p>索子だけの二人麻雀</p>
        </div>
        <Show when={props.session}>
          {(session) => <p class="lobby-current-user">{session().nickname} で参加中</p>}
        </Show>
      </header>
      <Show when={disabled()}>
        <p class="lobby-status" role="status">
          {checkingGuest()
            ? "安全確認をしています。必要な場合は画面の案内に従ってください。"
            : "通信中・操作結果を待っています"}
        </p>
      </Show>
      <Show when={localError() || props.error}>
        <p class="lobby-error" role="alert">
          {localError() || props.error}
        </p>
      </Show>
      <Switch>
        <Match when={!props.session}>
          <section class="lobby-section" aria-labelledby="guest-heading">
            <h2 id="guest-heading">ゲストで始める</h2>
            <Show
              when={props.guestBeta}
              fallback={
                <p>
                  同じブラウザのセッションで再開できます。ブラウザデータを削除すると復元できません。
                </p>
              }
            >
              <p>公開βでは新しいゲストで始めます。試遊版の戦績は引き継ぎません。</p>
              <p>
                同じブラウザで再開できます。Cookieは発行から30日で失効し、延長されません。Cookieを削除すると元のゲストには戻れません。
              </p>
              <details class="lobby-settings">
                <summary>ゲストIDと戦績は最終利用から30日経過後に自動削除</summary>
                <p>
                  最終利用日の翌日0時（UTC）から満30日後、定期処理でID・戦績・セッションを削除します。着席中や戦績の反映待ち、処理の停止中は削除が遅れます。
                </p>
                <p>
                  結果は対戦終了から30分間確認できます。相手の集計は残り、二重集計を防ぐ照合記録は期限を設けず保存します。操作設定は端末に残ります。
                </p>
                <p>
                  ゲーム独自の認証ログは保存しません。限定検証で使うCloudflare
                  Accessのログは24時間残ります。アプリから削除しても、Cloudflareのバックアップにはデータが残る場合があります。復元可能な期間は、アカウント用DBは7日、卓は30日です。
                </p>
              </details>
            </Show>
            <form
              novalidate
              onSubmit={(event) => {
                event.preventDefault();
                void startGuest();
              }}
            >
              <label for="lobby-nickname">ニックネーム</label>
              <p id="lobby-nickname-hint" class="lobby-hint">
                1〜12文字。ほかの人と同じ名前も使えます。
              </p>
              <input
                id="lobby-nickname"
                autocomplete="nickname"
                value={nickname()}
                aria-invalid={nicknameError() !== ""}
                aria-describedby="lobby-nickname-hint lobby-nickname-error"
                disabled={disabled()}
                onInput={(event) => {
                  setNickname(event.currentTarget.value);
                  setNicknameError("");
                }}
              />
              <p id="lobby-nickname-error" class="lobby-error" aria-live="polite">
                {nicknameError()}
              </p>
              <Show when={props.turnstileSiteKey?.trim()}>
                <p class="lobby-hint lobby-turnstile-hint">
                  初回のみ安全確認を行います。必要な場合は画面の案内に従ってください。
                </p>
                <div class="lobby-turnstile" ref={(element) => (turnstileContainer = element)} />
              </Show>
              <button class="primary" type="submit" disabled={disabled()}>
                ゲストで始める
              </button>
              <Show when={checkingGuest()}>
                <button type="button" onClick={cancelGuestCheck}>
                  安全確認を中止
                </button>
              </Show>
            </form>
            <Show
              when={
                props.passkeysAvailable &&
                !props.room &&
                !props.preview &&
                props.statistics.status === "closed"
              }
            >
              <div class="lobby-code-form">
                <button
                  type="button"
                  disabled={disabled()}
                  onClick={() => dispatch({ type: "request", command: { type: "loginPasskey" } })}
                >
                  パスキーでログイン
                </button>
              </div>
            </Show>
          </section>
        </Match>
        <Match when={roomKey(props.room)} keyed>
          {(key) => (
            <section class="lobby-section" aria-labelledby="room-heading">
              <h2 id="room-heading">待機室</h2>
              <Switch>
                <Match when={props.room?.status === "waiting"}>
                  <Rules mode={props.room!.mode} />
                  <p class="lobby-hint">待機期限 {expiresAt(props.room!.expiresAt)}</p>
                  <ul class="lobby-players" aria-label="参加者と準備状況" aria-live="polite">
                    <li>
                      <span>
                        <strong>{props.room!.names.A}</strong>（部屋主
                        {props.room!.seat === "A" ? "・自分" : ""}）
                      </span>
                      <span>{props.room!.ready.A ? "準備完了" : "未準備"}</span>
                    </li>
                    <li>
                      <span>
                        <strong>{props.room!.names.B ?? "参加者を待っています"}</strong>
                        {props.room!.seat === "B" ? "（自分）" : ""}
                      </span>
                      <span>
                        {props.room!.names.B === null
                          ? "空席"
                          : props.room!.ready.B
                            ? "準備完了"
                            : "未準備"}
                      </span>
                    </li>
                  </ul>
                  <Show when={props.room?.seat === "A" && props.invitation}>
                    {(invite) => (
                      <div class="lobby-invitation">
                        <h3>友人を招待</h3>
                        <Show
                          when={invite().token}
                          fallback={
                            <p class="lobby-hint">
                              招待URLは再表示できません。下の6桁の招待コードを相手に伝えてください。
                            </p>
                          }
                        >
                          <label for="lobby-url">招待URL</label>
                          <div class="lobby-copy-row">
                            <input
                              id="lobby-url"
                              readonly
                              value={url()}
                              onFocus={(event) => event.currentTarget.select()}
                            />
                            <button
                              type="button"
                              disabled={disabled() || !url()}
                              onClick={copyInvitation}
                            >
                              URLをコピー
                            </button>
                          </div>
                        </Show>
                        <p>
                          招待コード <strong>{invite().code}</strong>
                        </p>
                        <p class="lobby-hint">
                          招待先の本人確認はできません。知らない人が入った場合は開始前に部屋を削除してください。
                        </p>
                        <p class="lobby-hint" role="status">
                          {copyStatus()}
                        </p>
                      </div>
                    )}
                  </Show>
                  <p>
                    {props.connected
                      ? "両者が準備完了すると対局が始まります。"
                      : "卓への接続を待っています。"}
                  </p>
                  <div class="lobby-actions">
                    <button
                      class="primary"
                      type="button"
                      disabled={
                        disabled() ||
                        !props.connected ||
                        !props.room?.names.B ||
                        props.room.ready[props.room.seat]
                      }
                      aria-expanded={state().confirmation?.type === "ready"}
                      onClick={() => dispatch({ type: "request", command: { type: "ready" }, key })}
                    >
                      {props.room?.ready[props.room.seat] ? "準備完了" : "準備する"}
                    </button>
                    <button
                      type="button"
                      disabled={disabled() || !props.connected}
                      aria-expanded={state().confirmation?.type === "leave"}
                      onClick={() => dispatch({ type: "request", command: { type: "leave" }, key })}
                    >
                      {props.room?.seat === "A" ? "部屋を削除" : "部屋から退出"}
                    </button>
                  </div>
                  <Show when={props.connected && state().confirmation}>
                    {(confirmation) => (
                      <div class="lobby-confirm" role="group" aria-label="操作の確認">
                        <p>
                          {confirmation().type === "ready"
                            ? "準備を確定しますか？"
                            : props.room?.seat === "A"
                              ? "部屋を削除しますか？招待も無効になります。"
                              : "部屋から退出しますか？"}
                        </p>
                        <div class="lobby-actions">
                          <button
                            type="button"
                            disabled={disabled()}
                            onClick={() => dispatch({ type: "cancel" })}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={disabled()}
                            onClick={() => dispatch({ type: "confirm", key })}
                          >
                            {confirmation().type === "ready"
                              ? "準備を確定"
                              : props.room?.seat === "A"
                                ? "削除を確定"
                                : "退出を確定"}
                          </button>
                        </div>
                      </div>
                    )}
                  </Show>
                </Match>
                <Match when={props.room?.status === "starting"}>
                  <p role="status">対局の開始処理中です。更新して対局盤を開いてください。</p>
                </Match>
                <Match when={props.room?.status === "deleted" || props.room?.status === "expired"}>
                  <p>
                    {props.room?.status === "deleted"
                      ? "この部屋は削除されました。"
                      : "この部屋は期限切れです。"}
                    更新して状態を確認してください。
                  </p>
                </Match>
              </Switch>
              <div class="lobby-actions lobby-refresh">
                <button
                  type="button"
                  disabled={disabled()}
                  onClick={() => dispatch({ type: "request", command: { type: "refresh" }, key })}
                >
                  {props.room?.status === "starting" ? "更新して対局に戻る" : "状況を更新"}
                </button>
              </div>
            </section>
          )}
        </Match>
        <Match
          when={
            props.session && !props.room && !props.preview && props.statistics.status !== "closed"
          }
        >
          <Statistics
            state={props.statistics}
            onRetry={openStatistics}
            onClose={props.onCloseStatistics}
          />
        </Match>
        <Match when={previewKey(props.preview)} keyed>
          {(key) => (
            <section class="lobby-section" aria-labelledby="preview-heading">
              <h2 id="preview-heading">参加前の確認</h2>
              <p>
                部屋主 <strong class="lobby-name">{props.preview!.nickname}</strong>
              </p>
              <Rules mode={props.preview!.mode} />
              <p class="lobby-hint">待機期限 {expiresAt(props.preview!.expiresAt)}</p>
              <p>
                この画面を開いただけでは参加しません。部屋主と条件を確認してから参加してください。
              </p>
              <div class="lobby-actions">
                <button
                  class="primary"
                  type="button"
                  disabled={disabled()}
                  onClick={() => dispatch({ type: "request", command: { type: "join" }, key })}
                >
                  参加する
                </button>
                <button
                  type="button"
                  disabled={disabled()}
                  onClick={() =>
                    dispatch({ type: "request", command: { type: "cancelPreview" }, key })
                  }
                >
                  戻る
                </button>
              </div>
            </section>
          )}
        </Match>
        <Match when={state().rename}>
          {(rename) => {
            const key = rename().key;
            const current = () => (state().rename?.key === key ? state().rename : null);
            return (
              <RenameForm
                nickname={rename().nickname}
                invalid={rename().invalid}
                disabled={disabled()}
                onEdit={(nickname) => {
                  if (current()) dispatch({ type: "editRename", nickname });
                }}
                onSave={() => {
                  const editing = current();
                  if (editing) {
                    dispatch({
                      type: "request",
                      command: { type: "rename", nickname: editing.nickname },
                    });
                  }
                }}
                onCancel={() => {
                  if (current()) dispatch({ type: "cancel" });
                }}
              />
            );
          }}
        </Match>
        <Match when={state().management} keyed>
          {(management) => (
            <PasskeyManagementPanel
              slots={management.slots}
              confirmation={managedConfirmation()}
              disabled={disabled()}
              onAdd={() =>
                dispatch({
                  type: "managePasskey",
                  key: management.key,
                  command: { type: "addPasskey" },
                })
              }
              onRemove={(slot) =>
                dispatch({
                  type: "managePasskey",
                  key: management.key,
                  command: { type: "removePasskey", slot },
                })
              }
              onConfirm={(key) => {
                if (state().management?.key === management.key)
                  dispatch({ type: "confirmPasskey", key });
              }}
              onCancel={(key) => {
                if (state().management?.key === management.key)
                  dispatch({ type: "cancelPasskey", key });
              }}
              onClose={() =>
                dispatch({
                  type: "managePasskey",
                  key: management.key,
                  command: { type: "closePasskeys" },
                })
              }
            />
          )}
        </Match>
        <Match when={passkeyConfirmation()} keyed>
          {(confirmation) => {
            const key = confirmation.key;
            const current = () => passkeyConfirmation()?.key === key;
            return (
              <PasskeyConfirmationForm
                type={confirmation.type}
                registered={confirmation.registered === true}
                disabled={disabled()}
                onRegisterInstead={() => {
                  if (current()) dispatch({ type: "registerInstead", key });
                }}
                onConfirm={() => {
                  if (current()) dispatch({ type: "confirmPasskey", key });
                }}
                onCancel={() => {
                  if (current()) dispatch({ type: "cancel" });
                }}
              />
            );
          }}
        </Match>
        <Match when={deletionConfirmation()} keyed>
          {(confirmation) => (
            <AccountDeletionForm
              nickname={confirmation.nickname}
              registered={confirmation.registered === true}
              passkeysAvailable={props.passkeysAvailable === true}
              disabled={disabled()}
              onConfirm={() => dispatch({ type: "confirmDelete", key: confirmation.key })}
              onCancel={() => dispatch({ type: "cancelDelete", key: confirmation.key })}
            />
          )}
        </Match>
        <Match when={props.session}>
          <section class="lobby-section lobby-home" aria-labelledby="create-heading">
            <div class="lobby-section-heading">
              <h2 id="create-heading">対局を始める</h2>
              <button type="button" disabled={disabled()} onClick={openStatistics}>
                自分の戦績を見る
              </button>
            </div>
            <div class="lobby-home-grid">
              <div class="lobby-create">
                <label for="lobby-mode">対局形式</label>
                <select
                  id="lobby-mode"
                  disabled={disabled()}
                  value={mode()}
                  onChange={(event) => setMode(event.currentTarget.value as GameMode)}
                >
                  <option value="deathmatch" selected={mode() === "deathmatch"}>
                    デスマッチ
                  </option>
                  <option value="east" selected={mode() === "east"}>
                    東風戦
                  </option>
                  <option value="half" selected={mode() === "half"}>
                    半荘戦
                  </option>
                </select>
                <Rules mode={mode()} />
                <button
                  class="primary"
                  type="button"
                  disabled={disabled()}
                  onClick={() =>
                    dispatch({ type: "request", command: { type: "create", mode: mode() } })
                  }
                >
                  部屋を作る
                </button>
              </div>
              <form
                class="lobby-join"
                novalidate
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!/^[0-9]{6}$/.test(code())) {
                    setCodeError("半角数字6桁で入力してください。");
                    return;
                  }
                  setCodeError("");
                  dispatch({ type: "request", command: { type: "preview", code: code() } });
                }}
              >
                <label for="lobby-code">招待コード</label>
                <p id="lobby-code-hint" class="lobby-hint">
                  友人から受け取った半角数字6桁
                </p>
                <input
                  id="lobby-code"
                  inputmode="numeric"
                  autocomplete="off"
                  maxlength={6}
                  value={code()}
                  aria-invalid={codeError() !== ""}
                  aria-describedby="lobby-code-hint lobby-code-error"
                  disabled={disabled()}
                  onInput={(event) => {
                    setCode(event.currentTarget.value);
                    setCodeError("");
                  }}
                />
                <p id="lobby-code-error" class="lobby-error" aria-live="polite">
                  {codeError()}
                </p>
                <button type="submit" disabled={disabled()}>
                  部屋を確認
                </button>
              </form>
            </div>
            <details class="lobby-settings">
              <summary>設定</summary>
              <div class="lobby-actions">
                <button
                  type="button"
                  disabled={disabled()}
                  onClick={() => dispatch({ type: "openRename" })}
                >
                  名前を変更
                </button>
                <button
                  type="button"
                  disabled={disabled()}
                  onClick={() => dispatch({ type: "request", command: { type: "deleteAccount" } })}
                >
                  アカウントを削除
                </button>
                <Show when={props.passkeysAvailable}>
                  <Show
                    when={props.session?.registered}
                    fallback={
                      <button
                        type="button"
                        disabled={disabled()}
                        onClick={() =>
                          dispatch({ type: "request", command: { type: "registerPasskey" } })
                        }
                      >
                        パスキーを登録
                      </button>
                    }
                  >
                    <span>パスキー登録済み</span>
                    <button
                      type="button"
                      disabled={disabled()}
                      onClick={() =>
                        dispatch({ type: "request", command: { type: "listPasskeys" } })
                      }
                    >
                      パスキーを管理
                    </button>
                  </Show>
                  <button
                    type="button"
                    disabled={disabled()}
                    onClick={() => dispatch({ type: "request", command: { type: "loginPasskey" } })}
                  >
                    既存アカウントに切り替える
                  </button>
                </Show>
              </div>
              <InputSettings />
            </details>
          </section>
        </Match>
      </Switch>
    </main>
  );
}
