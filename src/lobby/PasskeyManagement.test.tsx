import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Lobby, PasskeyConfirmationForm, PasskeyManagementPanel } from "./Lobby";
import { initialInteraction, transition, type LobbyContext, type LobbyState } from "./interaction";
import type { LobbyProps, RoomView } from "./protocol";

const session = { nickname: "自分", registered: true };
const room: RoomView = {
  roomId: "room-1",
  mode: "deathmatch",
  status: "waiting",
  expiresAt: 1_700_000_000_000,
  revision: 1,
  seat: "A",
  names: { A: "自分", B: null },
  ready: { A: false, B: false },
};
const preview = { roomId: "room-2", nickname: "部屋主", expiresAt: 1, mode: "east" as const };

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

function opened(ctx: LobbyContext): LobbyState {
  const state = transition(initialInteraction, { type: "sync" }, ctx).state;
  if (!state.management) throw new Error("管理画面がありません");
  return state;
}

function managementKey(state: LobbyState): object {
  if (!state.management) throw new Error("管理画面がありません");
  return state.management.key;
}

function confirmationKey(state: LobbyState): object {
  if (!state.confirmation || !("key" in state.confirmation)) throw new Error("確認がありません");
  return state.confirmation.key;
}

function request(
  state: LobbyState,
  ctx: LobbyContext,
  command: { type: "addPasskey" | "closePasskeys" } | { type: "removePasskey"; slot: number },
) {
  return transition(state, { type: "managePasskey", key: managementKey(state), command }, ctx);
}

it("登録済み本人の未着席ロビーにパスキー管理の入口を表示する", () => {
  expect(render()).toContain("パスキーを管理");
  for (const overrides of [
    { session: null },
    { session: { nickname: "ゲスト" } },
    { passkeysAvailable: false },
    { room },
    { preview },
    { statistics: { status: "loading" } as const },
  ]) {
    expect(render(overrides)).not.toContain("パスキーを管理");
  }
  expect(render({ busy: true })).toMatch(/<button[^>]*disabled[^>]*>パスキーを管理<\/button>/);
});

it("初回登録時に予備のパスキー登録を案内する", () => {
  const html = renderToString(() => (
    <PasskeyConfirmationForm
      type="registerPasskey"
      registered={false}
      disabled={false}
      onRegisterInstead={() => {}}
      onConfirm={() => {}}
      onCancel={() => {}}
    />
  ));
  expect(html).toContain("予備のパスキーも登録しておいてください");
  expect(html).not.toContain("今後対応する予定");
});

it("一覧には固定の登録番号を登録順に示し、最後の1本と最大8本を区別する", () => {
  const html = render({ keySlots: [1, 4, 9] });
  expect(html).toContain("登録済み 3本（最大8本）");
  expect(html.indexOf("登録番号 1")).toBeLessThan(html.indexOf("登録番号 4"));
  expect(html.indexOf("登録番号 4")).toBeLessThan(html.indexOf("登録番号 9"));
  for (const text of [
    "登録番号1を削除",
    "登録番号4を削除",
    "登録番号9を削除",
    "予備のパスキーを追加",
    "閉じる",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("部屋を作る");
  expect(render({ keySlots: [1] })).toMatch(/<button[^>]*disabled[^>]*>登録番号1を削除<\/button>/);
  expect(render({ keySlots: [1, 2, 3, 4, 5, 6, 7, 9] })).toMatch(
    /<button[^>]*disabled[^>]*>予備のパスキーを追加<\/button>/,
  );
  expect(render({ keySlots: [] })).toContain("登録済みのパスキーがありません");
});

it("確認画面に対象番号・再認証・サービス側だけの削除と取消を示す", () => {
  const ctx = context({ keySlots: [1, 4] });
  const state = opened(ctx);
  for (const command of [{ type: "addPasskey" }, { type: "removePasskey", slot: 4 }] as const) {
    const confirmation = request(state, ctx, command).state.confirmation;
    if (
      !confirmation ||
      (confirmation.type !== "addPasskey" && confirmation.type !== "removePasskey")
    )
      throw new Error("管理操作の確認がありません");
    const view = (disabled: boolean) =>
      renderToString(() => (
        <PasskeyManagementPanel
          slots={[1, 4]}
          confirmation={confirmation}
          disabled={disabled}
          onAdd={() => {}}
          onRemove={() => {}}
          onConfirm={() => {}}
          onCancel={() => {}}
          onClose={() => {}}
        />
      )).replace(/<!--.*?-->/g, "");
    const html = view(false);
    expect(html).toContain("再認証");
    expect(html).toContain("取消");
    expect(html).toContain(command.type === "addPasskey" ? "追加を確定" : "削除を確定");
    if (command.type === "addPasskey") expect(html).toContain("既存のパスキーで再認証");
    else {
      expect(html).toContain("登録番号 4");
      expect(html).toContain("残すパスキーのうち1本で再認証");
      expect(html).toContain("端末のパスキーは削除されません");
    }
    expect(view(true)).toMatch(/<button[^>]*disabled[^>]*>取消<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>閉じる<\/button>/);
  }
});

it("一覧取得は登録済みの本人だけが一度開始し、一覧を閉じられる", () => {
  const ctx = context();
  const event = { type: "request", command: { type: "listPasskeys" } } as const;
  const first = transition(initialInteraction, event, ctx);
  expect(first.effect).toEqual(event.command);
  expect(transition(first.state, event, ctx).effect).toBeUndefined();
  for (const changed of [
    { ...ctx, session: null },
    { ...ctx, session: { nickname: "ゲスト" } },
    { ...ctx, passkeysAvailable: false },
    { ...ctx, busy: true },
    { ...ctx, room },
    { ...ctx, preview },
    { ...ctx, statistics: { status: "loading" } as const },
  ])
    expect(transition(initialInteraction, event, changed).effect).toBeUndefined();
  const inFlight = transition(first.state, { type: "sync" }, { ...ctx, busy: true }).state;
  const shown = context({ keySlots: [1], busy: true });
  const received = transition(inFlight, { type: "sync" }, shown).state;
  const ready = transition(received, { type: "sync" }, { ...shown, busy: false }).state;
  const close = request(ready, { ...shown, busy: false }, { type: "closePasskeys" });
  expect(close.effect).toEqual({ type: "closePasskeys" });
  expect(
    request(close.state, { ...shown, busy: false }, { type: "closePasskeys" }).effect,
  ).toBeUndefined();
  const closed = transition(close.state, { type: "sync" }, ctx).state;
  expect(closed.management).toBeNull();
  expect(transition(closed, event, ctx).effect).toEqual(event.command);
});

it("追加と対象番号の削除は確認後に一度だけ送り、取消や別操作からは送らない", () => {
  const ctx = context({ keySlots: [1, 4, 9] });
  for (const command of [{ type: "addPasskey" }, { type: "removePasskey", slot: 4 }] as const) {
    const state = opened(ctx);
    const selected = request(state, ctx, command);
    expect(selected.effect).toBeUndefined();
    const key = confirmationKey(selected.state);
    expect(request(selected.state, ctx, { type: "closePasskeys" }).effect).toBeUndefined();
    expect(transition(selected.state, { type: "openRename" }, ctx).state.rename).toBeNull();
    expect(
      transition(selected.state, { type: "request", command: { type: "create" } }, ctx).effect,
    ).toBeUndefined();
    const canceled = transition(selected.state, { type: "cancel" }, ctx).state;
    expect(transition(canceled, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
    const reopened = request(canceled, ctx, command).state;
    expect(transition(reopened, { type: "confirmPasskey", key }, ctx).effect).toBeUndefined();
    expect(transition(reopened, { type: "cancelPasskey", key }, ctx).state.confirmation).toBe(
      reopened.confirmation,
    );
    const newKey = confirmationKey(reopened);
    const sent = transition(reopened, { type: "confirmPasskey", key: newKey }, ctx);
    expect(sent.effect).toEqual(command);
    expect(
      transition(sent.state, { type: "confirmPasskey", key: newKey }, ctx).effect,
    ).toBeUndefined();
    expect(request(sent.state, ctx, command).effect).toBeUndefined();
  }
});

it("最後の1本・最大8本・存在しない番号・確認を経ない送信を拒否する", () => {
  const single = context({ keySlots: [4] });
  expect(
    request(opened(single), single, { type: "removePasskey", slot: 4 }).state.confirmation,
  ).toBeNull();
  const maximum = context({ keySlots: [1, 2, 3, 5, 6, 7, 8, 10] });
  expect(request(opened(maximum), maximum, { type: "addPasskey" }).state.confirmation).toBeNull();
  const empty = context({ keySlots: [] });
  expect(request(opened(empty), empty, { type: "addPasskey" }).state.confirmation).toBeNull();
  const ctx = context({ keySlots: [1, 4, 9] });
  const state = opened(ctx);
  for (const slot of [0, -1, 2, 4.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(request(state, ctx, { type: "removePasskey", slot }).state.confirmation).toBeNull();
  }
  for (const command of [
    { type: "addPasskey" },
    { type: "removePasskey", slot: 4 },
    { type: "closePasskeys" },
  ] as const) {
    expect(transition(state, { type: "request", command }, ctx).effect).toBeUndefined();
  }
});

it("本人・画面・一覧・接続・busyが変わると古い確認と画面から送れない", () => {
  const slots = [1, 4, 9];
  const ctx = context({ keySlots: slots });
  const state = opened(ctx);
  const key = managementKey(state);
  const selected = request(state, ctx, { type: "removePasskey", slot: 4 }).state;
  const confirm = confirmationKey(selected);
  for (const changed of [
    { ...ctx, session: null },
    { ...ctx, session: { ...session } },
    { ...ctx, session: { nickname: "別の本人", registered: true } },
    { ...ctx, session: { nickname: "自分", registered: false } },
    { ...ctx, passkeysAvailable: false },
    { ...ctx, room },
    { ...ctx, preview },
    { ...ctx, statistics: { status: "loading" } as const },
    { ...ctx, keySlots: null },
    { ...ctx, keySlots: undefined },
    { ...ctx, keySlots: [1, 9] },
    { ...ctx, keySlots: [...slots] },
    { ...ctx, busy: true },
    { ...ctx, connected: true },
  ]) {
    expect(
      transition(selected, { type: "confirmPasskey", key: confirm }, changed).effect,
    ).toBeUndefined();
    const invalidated = transition(selected, { type: "sync" }, changed).state;
    expect(invalidated.confirmation).toBeNull();
    const restored = transition(invalidated, { type: "sync" }, ctx).state;
    expect(
      transition(restored, { type: "confirmPasskey", key: confirm }, ctx).effect,
    ).toBeUndefined();
    expect(
      transition(
        restored,
        { type: "managePasskey", key, command: { type: "removePasskey", slot: 4 } },
        ctx,
      ).state.confirmation,
    ).toBeNull();
  }
  const mutated = [1, 4];
  const mutableContext = context({ keySlots: mutated });
  const before = request(opened(mutableContext), mutableContext, {
    type: "removePasskey",
    slot: 4,
  }).state;
  mutated.splice(1, 1);
  expect(
    transition(before, { type: "confirmPasskey", key: confirmationKey(before) }, mutableContext)
      .effect,
  ).toBeUndefined();
});

it("閉じて開き直した一覧では同じ番号や配列でも古いボタンを拒否する", () => {
  const slots = [1, 4];
  const ctx = context({ keySlots: slots });
  const first = opened(ctx);
  const oldKey = managementKey(first);
  const closed = transition(first, { type: "sync" }, { ...ctx, keySlots: null }).state;
  const second = transition(closed, { type: "sync" }, ctx).state;
  expect(managementKey(second)).not.toBe(oldKey);
  expect(
    transition(
      second,
      { type: "managePasskey", key: oldKey, command: { type: "removePasskey", slot: 4 } },
      ctx,
    ).state.confirmation,
  ).toBeNull();
  expect(request(second, ctx, { type: "removePasskey", slot: 4 }).state.confirmation?.type).toBe(
    "removePasskey",
  );
});

it("成功後の本人と番号一覧を反映し、更新前の画面から送らない", () => {
  const ctx = context({ keySlots: [1] });
  const initial = opened(ctx);
  const oldManagementKey = managementKey(initial);
  const selected = request(initial, ctx, { type: "addPasskey" }).state;
  const oldConfirmationKey = confirmationKey(selected);
  const sent = transition(selected, { type: "confirmPasskey", key: oldConfirmationKey }, ctx).state;
  const busy = transition(sent, { type: "sync" }, { ...ctx, busy: true }).state;
  const updated = context({ session: { ...session }, keySlots: [1, 4], busy: true });
  const received = transition(busy, { type: "sync" }, updated).state;
  const settled = transition(received, { type: "sync" }, { ...updated, busy: false }).state;
  expect(settled.management?.slots).toEqual([1, 4]);
  expect(settled.pending).toBeNull();
  expect(
    transition(
      settled,
      { type: "confirmPasskey", key: oldConfirmationKey },
      { ...updated, busy: false },
    ).effect,
  ).toBeUndefined();
  expect(
    transition(
      settled,
      { type: "managePasskey", key: oldManagementKey, command: { type: "removePasskey", slot: 1 } },
      { ...updated, busy: false },
    ).state.confirmation,
  ).toBeNull();
  expect(
    request(settled, { ...updated, busy: false }, { type: "removePasskey", slot: 1 }).state
      .confirmation?.type,
  ).toBe("removePasskey");
});

it("失敗後は古い確認を再送せず新たな確認で再試行できる", () => {
  const ctx = context({ keySlots: [1, 4] });
  const selected = request(opened(ctx), ctx, { type: "addPasskey" }).state;
  const key = confirmationKey(selected);
  const sent = transition(selected, { type: "confirmPasskey", key }, ctx).state;
  const busy = transition(sent, { type: "sync" }, { ...ctx, busy: true }).state;
  const failedContext = { ...ctx, error: "追加できませんでした" };
  const failed = transition(busy, { type: "sync" }, failedContext).state;
  expect(transition(failed, { type: "confirmPasskey", key }, failedContext).effect).toBeUndefined();
  const retry = request(failed, failedContext, { type: "addPasskey" }).state;
  expect(
    transition(retry, { type: "confirmPasskey", key: confirmationKey(retry) }, failedContext)
      .effect,
  ).toEqual({ type: "addPasskey" });
});
