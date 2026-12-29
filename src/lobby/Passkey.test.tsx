import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Lobby, PasskeyConfirmationForm } from "./Lobby";
import { initialInteraction, transition, type LobbyContext, type LobbyState } from "./interaction";
import type { LobbyProps, RoomView } from "./protocol";

const session = { nickname: "自分" };
const preview = {
  roomId: "room-1",
  nickname: "部屋主",
  expiresAt: 1_700_000_000_000,
  mode: "deathmatch" as const,
};
const room: RoomView = {
  roomId: "room-1",
  mode: "deathmatch",
  status: "waiting",
  expiresAt: 1_700_000_000_000,
  revision: 1,
  seat: "A",
  names: { A: "部屋主", B: "参加者" },
  ready: { A: false, B: false },
};

function context(overrides: Partial<LobbyContext> = {}): LobbyContext {
  return {
    session,
    passkeysAvailable: true,
    room: null,
    preview: null,
    busy: false,
    error: "",
    statistics: { status: "closed" },
    ...overrides,
  };
}

function render(overrides: Partial<LobbyProps> = {}) {
  const props: LobbyProps = {
    ...context(),
    invitation: null,
    connected: true,
    onCommand: () => {},
    onOpenStatistics: () => {},
    onCloseStatistics: () => {},
    ...overrides,
  };
  return renderToString(() => <Lobby {...props} />).replace(/<!--.*?-->/g, "");
}

function passkeyKey(state: LobbyState): object {
  if (!state.confirmation || !("key" in state.confirmation)) throw new Error("確認がありません");
  return state.confirmation.key;
}

it("未ログイン時はパスキーログインをゲスト登録と別に一度だけ開始する", () => {
  const ctx = context({ session: null });
  const event = { type: "request", command: { type: "loginPasskey" } } as const;
  const first = transition(initialInteraction, event, ctx);
  expect(first.effect).toEqual(event.command);
  expect(transition(first.state, event, ctx).effect).toBeUndefined();
  expect(
    transition(first.state, { type: "request", command: { type: "guest", nickname: "名前" } }, ctx)
      .effect,
  ).toBeUndefined();
  expect(
    transition(initialInteraction, event, { ...ctx, passkeysAvailable: false }).effect,
  ).toBeUndefined();
  expect(
    transition(
      initialInteraction,
      { type: "request", command: { type: "guest", nickname: "名前" } },
      { ...ctx, passkeysAvailable: false },
    ).effect,
  ).toEqual({ type: "guest", nickname: "名前" });
});

it("未登録のゲストは登録を確認してから一度だけ開始する", () => {
  const ctx = context();
  const command = { type: "registerPasskey" } as const;
  const opened = transition(initialInteraction, { type: "request", command }, ctx);
  expect(opened.effect).toBeUndefined();
  expect(opened.state.confirmation?.type).toBe("registerPasskey");
  const key = passkeyKey(opened.state);
  expect(transition(opened.state, { type: "cancel" }, ctx).state.confirmation).toBeNull();
  expect(
    transition(opened.state, { type: "request", command: { type: "create" } }, ctx).effect,
  ).toBeUndefined();
  expect(transition(opened.state, { type: "openRename" }, ctx).state.rename).toBeNull();
  const confirmed = transition(opened.state, { type: "confirmPasskey", key }, ctx);
  expect(confirmed.effect).toEqual(command);
  expect(transition(confirmed.state, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
  const inFlight = transition(confirmed.state, { type: "sync" }, { ...ctx, busy: true }).state;
  const failedContext = { ...ctx, error: "登録できませんでした" };
  const failed = transition(inFlight, { type: "sync" }, failedContext).state;
  expect(failed.pending).toBeNull();
  expect(transition(failed, { type: "confirmPasskey", key }, failedContext).effect).toBeUndefined();
  expect(
    transition(failed, { type: "request", command }, failedContext).state.confirmation?.type,
  ).toBe("registerPasskey");
  expect(transition(confirmed.state, { type: "failed" }, ctx).state.pending).toBeNull();
});

it("別ID切替では登録して残す・了承して切替・取消を選べる", () => {
  const ctx = context();
  const command = { type: "loginPasskey" } as const;
  const opened = transition(initialInteraction, { type: "request", command }, ctx).state;
  const key = passkeyKey(opened);
  expect(opened.confirmation?.type).toBe("loginPasskey");
  const canceled = transition(opened, { type: "cancel" }, ctx).state;
  expect(transition(canceled, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
  const register = transition(opened, { type: "registerInstead", key }, ctx);
  expect(register.effect).toBeUndefined();
  expect(register.state.confirmation?.type).toBe("registerPasskey");
  const registrationKey = passkeyKey(register.state);
  expect(registrationKey).not.toBe(key);
  expect(transition(register.state, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
  expect(
    transition(register.state, { type: "confirmPasskey", key: registrationKey }, ctx).effect,
  ).toEqual({ type: "registerPasskey" });
  const switched = transition(opened, { type: "confirmPasskey", key }, ctx);
  expect(switched.effect).toEqual(command);
  expect(transition(switched.state, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
  const inFlight = transition(switched.state, { type: "sync" }, { ...ctx, busy: true }).state;
  const failedContext = { ...ctx, error: "ログインできませんでした" };
  const failed = transition(inFlight, { type: "sync" }, failedContext).state;
  expect(transition(failed, { type: "confirmPasskey", key }, failedContext).effect).toBeUndefined();
  expect(
    transition(failed, { type: "request", command }, failedContext).state.confirmation?.type,
  ).toBe("loginPasskey");
});

it("登録済みでは初回登録を始めず、別IDへの切替だけ確認できる", () => {
  const ctx = context({ session: { ...session, registered: true } });
  expect(
    transition(initialInteraction, { type: "request", command: { type: "registerPasskey" } }, ctx)
      .state.confirmation,
  ).toBeNull();
  const opened = transition(
    initialInteraction,
    { type: "request", command: { type: "loginPasskey" } },
    ctx,
  ).state;
  const key = passkeyKey(opened);
  expect(transition(opened, { type: "registerInstead", key }, ctx).state.confirmation?.type).toBe(
    "loginPasskey",
  );
  expect(transition(opened, { type: "confirmPasskey", key }, ctx).effect).toEqual({
    type: "loginPasskey",
  });
});

it("本人・画面・利用可否・busyの変化でパスキー確認を破棄する", () => {
  const ctx = context();
  for (const type of ["registerPasskey", "loginPasskey"] as const) {
    const opened = transition(
      initialInteraction,
      { type: "request", command: { type } },
      ctx,
    ).state;
    const key = passkeyKey(opened);
    for (const changed of [
      { ...ctx, session: null },
      { ...ctx, session: { ...session } },
      { ...ctx, session: { ...session, registered: true } },
      { ...ctx, room },
      { ...ctx, preview },
      { ...ctx, statistics: { status: "loading" } as const },
      { ...ctx, passkeysAvailable: false },
      { ...ctx, busy: true },
    ]) {
      const invalidated = transition(opened, { type: "sync" }, changed).state;
      expect(invalidated.confirmation).toBeNull();
      expect(transition(invalidated, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
      expect(transition(opened, { type: "confirmPasskey", key }, changed).effect).toBeUndefined();
    }
    const mutableSession = { nickname: "同じ本人", registered: false };
    const mutableContext = context({ session: mutableSession });
    const beforeMutation = transition(
      initialInteraction,
      { type: "request", command: { type } },
      mutableContext,
    ).state;
    mutableSession.registered = true;
    expect(
      transition(
        beforeMutation,
        { type: "confirmPasskey", key: passkeyKey(beforeMutation) },
        mutableContext,
      ).effect,
    ).toBeUndefined();
    mutableSession.registered = false;
    mutableSession.nickname = "変更後";
    expect(
      transition(
        beforeMutation,
        { type: "confirmPasskey", key: passkeyKey(beforeMutation) },
        mutableContext,
      ).effect,
    ).toBeUndefined();
  }
});

it("確認の開き直し後は古い確認キーを受け付けない", () => {
  const ctx = context();
  const request = { type: "request", command: { type: "loginPasskey" } } as const;
  const first = transition(initialInteraction, request, ctx).state;
  const oldKey = passkeyKey(first);
  const canceled = transition(first, { type: "cancel" }, ctx).state;
  const reopened = transition(canceled, request, ctx).state;
  const newKey = passkeyKey(reopened);
  expect(newKey).not.toBe(oldKey);
  expect(transition(reopened, { type: "confirmPasskey", key: oldKey }, ctx).effect).toBeUndefined();
  expect(transition(reopened, { type: "registerInstead", key: oldKey }, ctx).state).toBe(reopened);
  expect(transition(reopened, { type: "confirmPasskey", key: newKey }, ctx).effect).toEqual({
    type: "loginPasskey",
  });
});

it("パスキー操作は未着席かつ予約・通信・別画面がない場合に限る", () => {
  const idle = context();
  const pending = transition(
    initialInteraction,
    { type: "request", command: { type: "create" } },
    idle,
  ).state;
  const editing = transition(initialInteraction, { type: "openRename" }, idle).state;
  const cases = [
    { state: initialInteraction, context: { ...idle, passkeysAvailable: false } },
    { state: initialInteraction, context: { ...idle, room } },
    { state: initialInteraction, context: { ...idle, preview } },
    { state: initialInteraction, context: { ...idle, busy: true } },
    { state: initialInteraction, context: { ...idle, statistics: { status: "loading" } as const } },
    { state: pending, context: idle },
    { state: editing, context: idle },
  ];
  for (const { state, context: unavailable } of cases) {
    for (const type of ["registerPasskey", "loginPasskey"] as const) {
      const result = transition(state, { type: "request", command: { type } }, unavailable);
      expect(result.effect).toBeUndefined();
      expect(result.state.confirmation).toBeNull();
    }
  }
  expect(
    transition(
      initialInteraction,
      { type: "request", command: { type: "registerPasskey" } },
      { ...idle, session: null },
    ).effect,
  ).toBeUndefined();
});

it("パスキーの入口は対応する画面だけに出し、ゲスト利用を妨げない", () => {
  const guest = render({ session: null });
  expect(guest).toContain("ゲストで始める");
  expect(render({ connected: false })).toContain("パスキーを登録");
  expect(guest).toContain("パスキーでログイン");
  expect(render({ session: null, passkeysAvailable: false })).not.toContain("パスキーでログイン");
  expect(render({ session: null, passkeysAvailable: false })).toContain("ゲストで始める");
  expect(render({ session: null, room })).not.toContain("パスキーでログイン");
  const unregistered = render();
  expect(unregistered).toContain("パスキーを登録");
  expect(unregistered).toContain("既存アカウントに切り替える");
  expect(unregistered).toContain("名前を変更");
  expect(unregistered).toContain("自分の戦績を見る");
  const registered = render({ session: { ...session, registered: true } });
  expect(registered).toContain("パスキー登録済み");
  expect(registered).not.toContain("パスキーを登録");
  expect(registered).toContain("既存アカウントに切り替える");
  for (const overrides of [{ room }, { preview }, { statistics: { status: "loading" } as const }]) {
    const html = render(overrides);
    expect(html).not.toContain("パスキーを登録");
    expect(html).not.toContain("既存アカウントに切り替える");
  }
  const busy = render({ busy: true });
  expect(busy).toMatch(/<button[^>]*disabled[^>]*>パスキーを登録<\/button>/);
  expect(busy).toMatch(/<button[^>]*disabled[^>]*>既存アカウントに切り替える<\/button>/);
});

it("パスキーの確認に紛失時の制約と戦績・切替の選択肢を表示する", () => {
  const view = (type: "registerPasskey" | "loginPasskey", registered: boolean, disabled = false) =>
    renderToString(() => (
      <PasskeyConfirmationForm
        type={type}
        registered={registered}
        disabled={disabled}
        onRegisterInstead={() => {}}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    )).replace(/<!--.*?-->/g, "");
  const registration = view("registerPasskey", false);
  for (const text of [
    "すべてのパスキー",
    "ログインや再認証ができません",
    "予備のパスキーも登録",
    "登録を確定",
    "取消",
  ])
    expect(registration).toContain(text);
  const switching = view("loginPasskey", false);
  for (const text of [
    "戦績は移動・統合されません",
    "戻れなくなる場合",
    "今のゲストに登録して残す",
    "了承して切り替える",
    "取消",
  ])
    expect(switching).toContain(text);
  const registered = view("loginPasskey", true);
  expect(registered).toContain("戦績は移動・統合されません");
  expect(registered).not.toContain("戻れなくなる場合");
  expect(registered).not.toContain("今のゲストに登録して残す");
  const busy = view("loginPasskey", false, true);
  for (const text of ["取消", "今のゲストに登録して残す", "了承して切り替える"])
    expect(busy).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${text}</button>`));
});
