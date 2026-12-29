import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { AccountDeletionForm, Lobby } from "./Lobby";
import { initialInteraction, transition, type LobbyContext, type LobbyState } from "./interaction";
import type { LobbyProps, RoomView } from "./protocol";

const session = { nickname: "自分", registered: false };
const registered = { nickname: "自分", registered: true };
const room: RoomView = {
  roomId: "room-1",
  mode: "deathmatch",
  status: "waiting",
  expiresAt: 1,
  revision: 1,
  seat: "A",
  names: { A: "自分", B: null },
  ready: { A: false, B: false },
};
const preview = { roomId: "room-2", nickname: "部屋主", expiresAt: 1, mode: "east" as const };
const request = { type: "request", command: { type: "deleteAccount" } } as const;

function context(overrides: Partial<LobbyContext> = {}): LobbyContext {
  return {
    session,
    passkeysAvailable: true,
    keySlots: null,
    room: null,
    preview: null,
    connected: false,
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
    connected: false,
    onCommand: () => {},
    onOpenStatistics: () => {},
    onCloseStatistics: () => {},
    ...overrides,
  };
  return renderToString(() => <Lobby {...props} />).replace(/<!--.*?-->/g, "");
}

function confirmationKey(state: LobbyState): object {
  if (!state.confirmation || state.confirmation.type !== "deleteAccount")
    throw new Error("退会確認がありません");
  return state.confirmation.key;
}

it("未着席の本人にはWebAuthnの可否にかかわらず削除の入口を示す", () => {
  for (const overrides of [
    {},
    { session: registered },
    { passkeysAvailable: false },
    { session: registered, passkeysAvailable: false },
  ])
    expect(render(overrides)).toContain("アカウントを削除");
  for (const overrides of [
    { session: null },
    { room },
    { preview },
    { statistics: { status: "loading" } as const },
    { session: registered, keySlots: [1, 2] },
  ])
    expect(render(overrides)).not.toContain("アカウントを削除");
  expect(render({ busy: true })).toMatch(/<button[^>]*disabled[^>]*>アカウントを削除<\/button>/);
});

it("確認画面に本人、削除の影響、バックアップと本人確認を示す", () => {
  const view = (registered: boolean, passkeysAvailable: boolean, disabled = false) =>
    renderToString(() => (
      <AccountDeletionForm
        nickname={"<script>"}
        registered={registered}
        passkeysAvailable={passkeysAvailable}
        disabled={disabled}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    )).replace(/<!--.*?-->/g, "");
  const guest = view(false, false);
  for (const text of [
    "&lt;script>",
    "戦績",
    "登録",
    "復元できません",
    "相手の集計",
    "端末",
    "設定",
    "パスキー",
    "バックアップ",
    "取消",
    "削除を確定",
  ])
    expect(guest).toContain(text);
  expect(guest).not.toContain("<script>");
  expect(guest).toContain("パスキーは不要");
  expect(guest).not.toMatch(/<button[^>]*disabled[^>]*>削除を確定<\/button>/);
  const member = view(true, true);
  expect(member).toContain("パスキーによる本人確認が必要");
  expect(member).not.toContain("パスキーは不要");
  const unsupported = view(true, false);
  expect(unsupported).toContain("本人確認ができません");
  expect(unsupported).toMatch(/<button[^>]*disabled[^>]*>削除を確定<\/button>/);
  const busy = view(false, true, true);
  for (const text of ["取消", "削除を確定"])
    expect(busy).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${text}</button>`));
});

it("未着席の本人のみ確認でき、編集中・処理中・管理中には開けない", () => {
  const ctx = context();
  const editing = transition(initialInteraction, { type: "openRename" }, ctx).state;
  const pending = transition(
    initialInteraction,
    { type: "request", command: { type: "create" } },
    ctx,
  ).state;
  const managementContext = context({ session: registered, keySlots: [1, 2] });
  const management = transition(initialInteraction, { type: "sync" }, managementContext).state;
  for (const [state, current] of [
    [initialInteraction, context({ session: null })],
    [initialInteraction, context({ room })],
    [initialInteraction, context({ preview })],
    [initialInteraction, context({ statistics: { status: "loading" } })],
    [initialInteraction, context({ busy: true })],
    [editing, ctx],
    [pending, ctx],
    [management, managementContext],
  ] as const) {
    const result = transition(state, request, current);
    expect(result.effect).toBeUndefined();
    expect(result.state.confirmation).toBeNull();
  }
});

it("確認と取消の後、現在の本人の確認だけを一度送り、別操作を抑止する", () => {
  for (const ctx of [context(), context({ session: registered })]) {
    const opened = transition(initialInteraction, request, ctx);
    expect(opened.effect).toBeUndefined();
    const oldKey = confirmationKey(opened.state);
    expect(transition(opened.state, { type: "openRename" }, ctx).state.rename).toBeNull();
    expect(
      transition(opened.state, { type: "request", command: { type: "create" } }, ctx).effect,
    ).toBeUndefined();
    expect(transition(opened.state, request, ctx).effect).toBeUndefined();
    expect(
      transition(opened.state, { type: "confirmPasskey", key: oldKey }, ctx).effect,
    ).toBeUndefined();
    expect(
      transition(opened.state, { type: "cancelPasskey", key: oldKey }, ctx).state.confirmation,
    ).toBe(opened.state.confirmation);
    expect(transition(opened.state, { type: "cancel" }, ctx).state.confirmation).toBeNull();
    const canceled = transition(opened.state, { type: "cancelDelete", key: oldKey }, ctx).state;
    expect(
      transition(canceled, { type: "confirmDelete", key: oldKey }, ctx).effect,
    ).toBeUndefined();
    const reopened = transition(canceled, request, ctx).state;
    const key = confirmationKey(reopened);
    expect(key).not.toBe(oldKey);
    expect(
      transition(reopened, { type: "cancelDelete", key: oldKey }, ctx).state.confirmation,
    ).toBe(reopened.confirmation);
    expect(
      transition(reopened, { type: "confirmDelete", key: oldKey }, ctx).effect,
    ).toBeUndefined();
    const sent = transition(reopened, { type: "confirmDelete", key }, ctx);
    expect(sent.effect).toEqual({ type: "deleteAccount" });
    expect(transition(sent.state, { type: "confirmDelete", key }, ctx).effect).toBeUndefined();
    expect(transition(sent.state, request, ctx).effect).toBeUndefined();
    expect(
      transition(sent.state, { type: "request", command: { type: "create" } }, ctx).effect,
    ).toBeUndefined();
    const busy = transition(sent.state, { type: "sync" }, { ...ctx, busy: true }).state;
    const failed = transition(busy, { type: "sync" }, { ...ctx, error: "失敗" }).state;
    expect(transition(failed, { type: "confirmDelete", key }, ctx).effect).toBeUndefined();
    expect(transition(failed, request, ctx).state.confirmation?.type).toBe("deleteAccount");
  }
});

it("パスキーの確認キーから退会を確定・取消できない", () => {
  const ctx = context();
  const opened = transition(
    initialInteraction,
    { type: "request", command: { type: "registerPasskey" } },
    ctx,
  ).state;
  if (!opened.confirmation || !("key" in opened.confirmation)) throw new Error("確認がありません");
  const { key } = opened.confirmation;
  expect(transition(opened, { type: "confirmDelete", key }, ctx).effect).toBeUndefined();
  expect(transition(opened, { type: "cancelDelete", key }, ctx).state.confirmation).toBe(
    opened.confirmation,
  );
  expect(transition(opened, { type: "confirmPasskey", key }, ctx).effect).toEqual({
    type: "registerPasskey",
  });
});

it("ゲストはWebAuthn不要、登録済みはパスキー非対応なら確定できない", () => {
  for (const available of [false, undefined]) {
    const guest = context({ passkeysAvailable: available });
    const selected = transition(initialInteraction, request, guest).state;
    expect(
      transition(selected, { type: "confirmDelete", key: confirmationKey(selected) }, guest).effect,
    ).toEqual({ type: "deleteAccount" });
    const member = context({ session: registered, passkeysAvailable: available });
    const opened = transition(initialInteraction, request, member).state;
    expect(
      transition(opened, { type: "confirmDelete", key: confirmationKey(opened) }, member).effect,
    ).toBeUndefined();
  }
});

it("本人・着席・プレビュー・接続・画面・処理状態が変われば古い確認を使えない", () => {
  const ctx = context();
  const selected = transition(initialInteraction, request, ctx).state;
  const key = confirmationKey(selected);
  for (const changed of [
    { ...ctx, session: null },
    { ...ctx, session: { ...session } },
    { ...ctx, session: { nickname: "別人", registered: false } },
    { ...ctx, session: registered },
    { ...ctx, room },
    { ...ctx, preview },
    { ...ctx, connected: true },
    { ...ctx, passkeysAvailable: false },
    { ...ctx, error: "状態が変わりました" },
    { ...ctx, busy: true },
    { ...ctx, statistics: { status: "loading" } as const },
  ]) {
    expect(transition(selected, { type: "confirmDelete", key }, changed).effect).toBeUndefined();
    const invalidated = transition(selected, { type: "sync" }, changed).state;
    expect(invalidated.confirmation).toBeNull();
    const restored = transition(invalidated, { type: "sync" }, ctx).state;
    expect(transition(restored, { type: "confirmDelete", key }, ctx).effect).toBeUndefined();
  }
  for (const field of ["nickname", "registered"] as const) {
    const mutable = { ...session };
    const current = context({ session: mutable });
    const before = transition(initialInteraction, request, current).state;
    if (field === "nickname") mutable.nickname = "変更後";
    else mutable.registered = true;
    expect(
      transition(before, { type: "confirmDelete", key: confirmationKey(before) }, current).effect,
    ).toBeUndefined();
  }
  const reused = { ...session, sessionId: "session-before" };
  const sameReference = context({ session: reused });
  const beforeSwitch = transition(initialInteraction, request, sameReference).state;
  reused.sessionId = "session-after";
  expect(
    transition(
      beforeSwitch,
      { type: "confirmDelete", key: confirmationKey(beforeSwitch) },
      sameReference,
    ).effect,
  ).toBeUndefined();
  const member = context({ session: registered });
  const beforeList = transition(initialInteraction, request, member).state;
  expect(
    transition(
      beforeList,
      { type: "confirmDelete", key: confirmationKey(beforeList) },
      { ...member, keySlots: [1, 2] },
    ).effect,
  ).toBeUndefined();
});
