import { renderToString } from "solid-js/web";
import { expect, it, vi } from "vitest";
import { AccountDeletionForm } from "../lobby/Lobby";
import { Rematch, type RematchProps } from "./Rematch";
import { createRematch, readOffer, type RematchChoice, type RematchView } from "./rematch-state";
import {
  initialResultDeletion,
  Result,
  resultDeletionTransition,
  type ResultDeletionContext,
  type ResultDeletionState,
} from "./Result";
import type { FinishedMatch } from "./protocol";

const finished: FinishedMatch = {
  seat: "B",
  status: "pending",
  result: {
    kind: "surrender",
    loser: "B",
    at: 100_000,
    points: { A: 132_000, B: 68_000 },
    wins: { A: 2, B: 1 },
    chombos: { A: 0, B: 1 },
    durationMs: 3_726_000,
  },
};

function render(value: FinishedMatch) {
  return renderToString(() => (
    <Result finished={value} busy={false} error="" onRefresh={() => {}} onLobby={() => {}} />
  )).replace(/<!--.*?-->/g, "");
}

it("両者の勝敗理由・点数・収支・和了とチョンボ・時間を表示し、反映待ちは次戦を保留する", () => {
  const html = render(finished);
  for (const text of [
    "あなたの負け",
    "あなたが降参しました",
    "132,000点",
    "68,000点",
    "+32,000点",
    "-32,000点",
    "和了",
    "チョンボ",
    "2回",
    "1回",
    "1時間2分6秒",
    "戦績への反映待ち",
    "状況を更新",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("ロビーに戻る");
});

it("T13・T20・T21 反映待ちで本人情報がある場合だけ削除申請の入口を示す", () => {
  const deletion = {
    session: { nickname: "自分", sessionId: "session-1" },
    passkeysAvailable: false,
    onConfirm: () => {},
  };
  const view = (value: FinishedMatch, busy = false) =>
    renderToString(() => (
      <Result
        finished={value}
        busy={busy}
        error=""
        onRefresh={() => {}}
        onLobby={() => {}}
        deletion={deletion}
      />
    )).replace(/<!--.*?-->/g, "");

  expect(view(finished)).toContain("アカウントの削除を申請");
  expect(view(finished)).not.toContain("削除を申請する");
  expect(view(finished, true)).toMatch(
    /<button[^>]*disabled[^>]*>アカウントの削除を申請<\/button>/,
  );
  expect(view({ ...finished, status: "recorded" })).not.toContain("アカウントの削除を申請");
  expect(render(finished)).not.toContain("アカウントの削除を申請");
});

it("反映待ちの申請確認は受付後の影響・本人確認と削除対象外を区別する", () => {
  const view = (registered: boolean, passkeysAvailable: boolean, disabled = false) =>
    renderToString(() => (
      <AccountDeletionForm
        nickname="<自分>"
        registered={registered}
        passkeysAvailable={passkeysAvailable}
        disabled={disabled}
        pending
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    )).replace(/<!--.*?-->/g, "");

  const guest = view(false, false);
  for (const text of [
    "&lt;自分>",
    "ログインできなくなります",
    "戦績の反映後",
    "相手の集計",
    "ゲーム側のパスキー登録",
    "端末",
    "同期先",
    "バックアップ",
    "取消",
    "削除を申請する",
    "パスキーは不要",
  ])
    expect(guest).toContain(text);
  expect(guest).not.toMatch(/<button[^>]*disabled[^>]*>削除を申請する<\/button>/);
  const member = view(true, true);
  expect(member).toContain("パスキーによる本人確認が必要");
  expect(member).toContain("再認証");
  expect(member).not.toMatch(/<button[^>]*disabled[^>]*>削除を申請する<\/button>/);
  const unsupported = view(true, false);
  expect(unsupported).toContain("本人確認ができません");
  expect(unsupported).toMatch(/<button[^>]*disabled[^>]*>削除を申請する<\/button>/);
  const busy = view(false, true, true);
  for (const text of ["取消", "削除を申請する"])
    expect(busy).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${text}</button>`));
});

function deletionContext(): ResultDeletionContext {
  return {
    finished: { ...finished },
    deletion: {
      session: { nickname: "自分", registered: false, sessionId: "session-1" },
      passkeysAvailable: true,
      onConfirm: () => {},
    },
    busy: false,
    error: "",
  };
}

function openDeletion(context: ResultDeletionContext) {
  const synced = resultDeletionTransition(initialResultDeletion, { type: "sync" }, context).state;
  const opened = resultDeletionTransition(
    synced,
    { type: "open", revision: synced.revision },
    context,
  );
  expect(opened.effect).toBeUndefined();
  return opened.state;
}

function confirmationKey(state: ResultDeletionState): object {
  if (state.action.phase !== "confirm") throw new Error("削除申請の確認がありません");
  return state.action.key;
}

it("申請は再確認まで送らず、取消・再表示後の古い確認と連打を拒否する", () => {
  const context = deletionContext();
  const opened = openDeletion(context);
  const oldKey = confirmationKey(opened);
  const oldConfirm = { type: "confirm", revision: opened.revision, key: oldKey } as const;
  const cancelled = resultDeletionTransition(
    opened,
    { type: "cancel", revision: opened.revision, key: oldKey },
    context,
  ).state;
  expect(resultDeletionTransition(cancelled, oldConfirm, context).effect).toBeUndefined();

  const reopened = resultDeletionTransition(
    cancelled,
    { type: "open", revision: cancelled.revision },
    context,
  ).state;
  const key = confirmationKey(reopened);
  expect(key).not.toBe(oldKey);
  expect(resultDeletionTransition(reopened, oldConfirm, context).effect).toBeUndefined();
  const staleCancel = resultDeletionTransition(
    reopened,
    { type: "cancel", revision: reopened.revision, key: oldKey },
    context,
  ).state;
  expect(confirmationKey(staleCancel)).toBe(key);

  const confirm = { type: "confirm", revision: reopened.revision, key } as const;
  const sent = resultDeletionTransition(staleCancel, confirm, context);
  expect(sent.effect).toEqual({ key });
  expect(resultDeletionTransition(sent.state, confirm, context).effect).toBeUndefined();
  expect(
    resultDeletionTransition(sent.state, { type: "open", revision: sent.state.revision }, context)
      .state.action.phase,
  ).toBe("sent");

  const busy = resultDeletionTransition(
    sent.state,
    { type: "sync" },
    { ...context, busy: true },
  ).state;
  const failed = resultDeletionTransition(
    busy,
    { type: "sync" },
    { ...context, error: "申請失敗" },
  ).state;
  expect(failed.action.phase).toBe("idle");
  expect(resultDeletionTransition(failed, confirm, context).effect).toBeUndefined();
  const retry = resultDeletionTransition(
    failed,
    { type: "open", revision: failed.revision },
    { ...context, error: "申請失敗" },
  ).state;
  expect(confirmationKey(retry)).not.toBe(key);
});

it("送信直後に本人や結果が変わっても、処理結果が分かる前に再送できない", () => {
  const context = deletionContext();
  const opened = openDeletion(context);
  const sent = resultDeletionTransition(
    opened,
    { type: "confirm", revision: opened.revision, key: confirmationKey(opened) },
    context,
  ).state;
  const switched = {
    ...context,
    finished: { ...context.finished },
    deletion: {
      ...context.deletion!,
      session: { ...context.deletion!.session, nickname: "別名", sessionId: "別人" },
    },
  };
  const changed = resultDeletionTransition(sent, { type: "sync" }, switched).state;
  expect(changed.action.phase).toBe("sent");
  const restored = resultDeletionTransition(changed, { type: "sync" }, context).state;
  expect(
    resultDeletionTransition(restored, { type: "open", revision: restored.revision }, context).state
      .action.phase,
  ).toBe("sent");
  const busy = resultDeletionTransition(
    restored,
    { type: "sync" },
    { ...context, busy: true },
  ).state;
  const settled = resultDeletionTransition(busy, { type: "sync" }, context).state;
  expect(settled.action.phase).toBe("idle");
});

it("本人・対戦結果・状態・処理・エラーが変わると古い確認と入口は無効になる", () => {
  const context = deletionContext();
  const opened = openDeletion(context);
  const key = confirmationKey(opened);
  const confirm = { type: "confirm", revision: opened.revision, key } as const;
  const session = context.deletion!.session;
  for (const changed of [
    { ...context, finished: { ...finished, status: "recorded" as const } },
    { ...context, finished: { ...finished } },
    { ...context, finished: { ...finished, result: { ...finished.result, at: 100_001 } } },
    { ...context, deletion: undefined },
    { ...context, deletion: { ...context.deletion!, session: { ...session } } },
    { ...context, deletion: { ...context.deletion!, session: { ...session, sessionId: "別人" } } },
    { ...context, deletion: { ...context.deletion!, session: { ...session, nickname: "別名" } } },
    { ...context, deletion: { ...context.deletion!, session: { ...session, registered: true } } },
    { ...context, deletion: { ...context.deletion!, passkeysAvailable: false } },
    { ...context, busy: true },
    { ...context, error: "状態が変わりました" },
  ]) {
    const attempted = resultDeletionTransition(opened, confirm, changed);
    expect(attempted.effect).toBeUndefined();
    expect(attempted.state.action.phase).toBe("idle");
    const restored = resultDeletionTransition(attempted.state, { type: "sync" }, context).state;
    expect(resultDeletionTransition(restored, confirm, context).effect).toBeUndefined();
    expect(
      resultDeletionTransition(restored, { type: "open", revision: opened.revision }, context).state
        .action.phase,
    ).toBe("idle");
  }
});

it("同じオブジェクトの本人情報が変わっても元の確認を使えない", () => {
  for (const field of ["sessionId", "nickname", "registered"] as const) {
    const context = deletionContext();
    const opened = openDeletion(context);
    const session = context.deletion!.session;
    if (field === "registered") session.registered = true;
    else session[field] = "変更後";
    const attempted = resultDeletionTransition(
      opened,
      { type: "confirm", revision: opened.revision, key: confirmationKey(opened) },
      context,
    );
    expect(attempted.effect).toBeUndefined();
    expect(attempted.state.action.phase).toBe("idle");
  }
});

it("ゲストはパスキー不要、登録済みは非対応なら確定できず、対応状況変更後は再確認する", () => {
  for (const registered of [false, true]) {
    const context = deletionContext();
    context.deletion!.session.registered = registered;
    context.deletion!.passkeysAvailable = false;
    const opened = openDeletion(context);
    const confirm = {
      type: "confirm",
      revision: opened.revision,
      key: confirmationKey(opened),
    } as const;
    const attempted = resultDeletionTransition(opened, confirm, context);
    expect(attempted.effect !== undefined).toBe(!registered);
    if (registered) {
      const supported = {
        ...context,
        deletion: { ...context.deletion!, passkeysAvailable: true },
      };
      expect(resultDeletionTransition(opened, confirm, supported).effect).toBeUndefined();
      const updated = resultDeletionTransition(opened, { type: "sync" }, supported).state;
      expect(updated.action.phase).toBe("idle");
      const reopened = resultDeletionTransition(
        updated,
        { type: "open", revision: updated.revision },
        supported,
      ).state;
      expect(
        resultDeletionTransition(
          reopened,
          { type: "confirm", revision: reopened.revision, key: confirmationKey(reopened) },
          supported,
        ).effect,
      ).toBeDefined();
    }
  }
});

it("送信開始に失敗したときは古い確認を破棄し、再確認からやり直せる", () => {
  const context = deletionContext();
  const opened = openDeletion(context);
  const key = confirmationKey(opened);
  const confirm = { type: "confirm", revision: opened.revision, key } as const;
  const sent = resultDeletionTransition(opened, confirm, context);
  const failed = resultDeletionTransition(sent.state, { type: "failed", key }, context).state;
  expect(failed.action.phase).toBe("idle");
  expect(resultDeletionTransition(failed, confirm, context).effect).toBeUndefined();
  const retry = resultDeletionTransition(
    failed,
    { type: "open", revision: failed.revision },
    context,
  ).state;
  expect(confirmationKey(retry)).not.toBe(key);
});

it("反映後はロビーに戻れ、引き分けは得点差だけで勝敗を決めない", () => {
  const html = render({
    ...finished,
    status: "recorded",
    result: { ...finished.result, kind: "settled", loser: null },
  });
  expect(html).toContain("引き分け");
  expect(html).toContain("ロビーに戻る");
  expect(html).not.toContain("状況を更新");
  expect(html).not.toContain("あなたの負け");
});

it("敗者がない降参結果を引き分けや相手の降参と決めつけない", () => {
  const html = render({
    ...finished,
    result: { ...finished.result, loser: null },
  });
  expect(html).toContain("勝敗を確認できません");
  expect(html).toContain("降参により対戦が終了しました");
  expect(html).not.toContain("引き分け");
});

it("T19 四槓子で飛び終了した最終局は雀頭だけでなく、暗槓4組の実牌も表示する", () => {
  const melds = ([2, 3, 4, 6] as const).map((rank) => ({
    kind: "closedKan" as const,
    tiles: [rank, rank, rank, rank],
  }));
  const points = { A: 292000, B: -92000 };
  const html = render({
    ...finished,
    result: {
      ...finished.result,
      kind: "settled",
      points,
      wins: { A: 1, B: 0 },
      chombos: { A: 0, B: 0 },
    },
    settlement: {
      matchId: "match",
      handId: "hand",
      version: 5,
      decision: null,
      lastOperationId: null,
      reserveMs: { A: 40000, B: 40000 },
      board: {
        seat: "B",
        dealer: "A",
        honba: 0,
        deposits: 0,
        wallRemaining: 5,
        players: {
          A: { points: points.A, handCount: 2, riichi: null, river: [], melds },
          B: { points: points.B, handCount: 13, riichi: null, river: [], melds: [] },
        },
        status: "win_settled",
        hands: { A: [8, 8], B: [1, 1, 1, 1, 5, 5, 5, 5, 7, 7, 7, 7, 8] },
        outcome: {
          kind: "win",
          winner: "A",
          method: "tsumo",
          rank: 8,
          delta: { A: 192000, B: -192000 },
          scoring: {
            kind: "yakuman",
            yakuman: ["suukantsu", "all_green", "four_concealed_triplets_single_wait"],
            multiplier: 4,
            payment: 192000,
            depositPoints: 0,
            shape: {
              kind: "standard",
              pair: 8,
              melds: melds.map(({ tiles }) => tiles.slice(0, 3)),
              winning: "pair",
            },
          },
        },
      },
    },
  });
  expect(html).toContain("四槓子・緑一色・四暗刻単騎 / 役満4倍");
  const kans = html.match(/role="group" aria-label="暗槓">[\s\S]*?<\/div>/g) ?? [];
  expect(kans).toHaveLength(4);
  for (const kan of kans) expect(kan.match(/role="img"/g)).toHaveLength(4);
});

it("切断理由と各席の勝敗を表示する", () => {
  const html = render({
    ...finished,
    status: "recorded",
    result: { ...finished.result, kind: "disconnect", loser: "A" },
  });
  expect(html).toContain("あなたの勝ち");
  expect(html).toContain("相手の切断");
});

function rematchProps(overrides: Partial<RematchProps> = {}): RematchProps {
  return {
    view: { status: "open", mode: "east", deadline: Date.now() + 30_000 },
    busy: false,
    error: "",
    onAccept: () => {},
    onDecline: () => {},
    onRefresh: () => {},
    onLobby: () => {},
    ...overrides,
  };
}

function renderRematch(props: RematchProps) {
  return renderToString(() => <Rematch {...props} />).replace(/<!--.*?-->/g, "");
}

it("T10 反映後だけ再戦を表示し、未指定時と反映待ちの操作を維持する", () => {
  const rematch = rematchProps();
  const result = (value: FinishedMatch) =>
    renderToString(() => (
      <Result
        finished={value}
        busy={false}
        error=""
        onRefresh={() => {}}
        onLobby={() => {}}
        deletion={{
          session: { nickname: "自分", sessionId: "session-1" },
          passkeysAvailable: false,
          onConfirm: () => {},
        }}
        rematch={rematch}
      />
    )).replace(/<!--.*?-->/g, "");

  const pending = result(finished);
  expect(pending).toContain("戦績への反映待ち");
  expect(pending).toContain("アカウントの削除を申請");
  expect(pending).not.toContain("再戦する");
  expect(pending).not.toContain("ロビーに戻る");

  const recorded = result({ ...finished, status: "recorded" });
  expect(recorded).toContain("戦績に反映しました");
  expect(recorded).toContain("再戦する");
  expect(recorded).not.toContain("アカウントの削除を申請");
  expect(recorded.match(/ロビーに戻る<\/button>/g)).toHaveLength(1);
  expect(render({ ...finished, status: "recorded" })).toContain("ロビーに戻る");
});

it("T10 同意前・相手の希望・同意待ちを区別し、辞退とロビー復帰の影響を示す", () => {
  const open = rematchProps();
  const cases = [
    { status: "open", text: "再戦する", absent: "再戦を受ける" },
    { status: "offered", text: "再戦を受ける", absent: "再戦する" },
    { status: "waiting", text: "相手の同意待ち", absent: "再戦を受ける" },
  ] as const;
  for (const { status, text, absent } of cases) {
    const html = renderRematch({ ...open, view: { ...open.view, status } });
    expect(html).toContain(text);
    expect(html).not.toContain(absent);
    for (const common of [
      "東風戦",
      "双方が同意すると",
      "辞退する",
      "ロビーに戻ると再戦を辞退します",
      "状況を更新",
      "ロビーに戻る",
      "（目安）",
    ])
      expect(html).toContain(common);
    if (status === "offered") expect(html).toContain("相手が再戦を希望しています");
  }
});

it("T10・T22 再戦の確認中、終了、期限切れ、枠不足、通信失敗を区別する", () => {
  const cases = [
    { status: "checking", text: "再戦の状況を確認しています" },
    { status: "closed", text: "再戦の受付は終了しました" },
    { status: "expired", text: "再戦の期限が切れました" },
    { status: "capacity", text: "再戦の受付枠が不足しています" },
    { status: "unavailable", text: "再戦の状況を確認できませんでした" },
  ] as const;
  for (const { status, text } of cases) {
    const html = renderRematch(rematchProps({ view: { status, mode: null, deadline: null } }));
    expect(html).toContain(text);
    expect(html.includes("状況を更新")).toBe(status !== "closed" && status !== "expired");
    expect(html).toContain("ロビーに戻る");
    expect(html).not.toContain("再戦する</button>");
    expect(html).not.toContain("再戦を受ける</button>");
  }
  const capacity = renderRematch(
    rematchProps({ view: { status: "capacity", mode: null, deadline: null } }),
  );
  expect(capacity).toContain("状況を更新して再試行");
  const checking = renderRematch(
    rematchProps({ view: { status: "checking", mode: null, deadline: null } }),
  );
  expect(checking).toContain("ロビーに戻ると再戦を辞退します");
  const returning = renderRematch(
    rematchProps({ view: { status: "checking", mode: "east", deadline: null, returning: true } }),
  );
  expect(returning).toContain("確認後にロビーへ戻ります");
  expect(returning).toMatch(/<button[^>]*disabled[^>]*>ロビーに戻る<\/button>/);
  const unavailable = renderRematch(
    rematchProps({
      view: { status: "unavailable", mode: null, deadline: null },
      error: "通信に失敗しました。<詳細>",
    }),
  );
  expect(unavailable).toContain('role="alert"');
  expect(unavailable).toContain("通信に失敗しました。&lt;詳細>");
});

it("T10 残り時間は目安として切り上げ、期限ちょうど以降は同意できない", () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(100_000);
    const props = rematchProps({ view: { status: "offered", mode: "half", deadline: 105_001 } });
    const first = renderRematch(props);
    expect(first).toContain("半荘戦");
    expect(first).toContain('aria-live="off">残り6秒（目安）');
    expect(first).not.toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
    vi.setSystemTime(105_000);
    expect(renderRematch(props)).toContain("残り1秒（目安）");
    vi.setSystemTime(105_001);
    const atDeadline = renderRematch(props);
    expect(atDeadline).toContain("残り0秒（目安）");
    expect(atDeadline).toContain('role="status">受付が終了した可能性があります');
    expect(atDeadline).toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
    expect(atDeadline).toContain("状況を更新");
    vi.setSystemTime(106_001);
    expect(renderRematch(props)).toContain("残り0秒（目安）");
  } finally {
    vi.useRealTimers();
  }
});

it("T10 期限が不明なときは同意せず状況を更新できる", () => {
  const html = renderRematch(
    rematchProps({ view: { status: "open", mode: "deathmatch", deadline: null } }),
  );
  expect(html).toContain("デスマッチ");
  expect(html).toMatch(/<button[^>]*disabled[^>]*>再戦する<\/button>/);
  expect(html).toContain("期限を確認できません。状況を更新してください");
});

it("T10 処理中は同意・辞退・更新・ロビー復帰を無効にする", () => {
  const html = renderRematch(rematchProps({ busy: true }));
  for (const label of ["再戦する", "辞退する", "状況を更新", "ロビーに戻る"])
    expect(html).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${label}</button>`));
});

it("does not display a late active status past the earliest known deadline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const offer = (status: "open" | "offered", serverNow: number) => ({
    rematch: { status, roomId: previous, mode: "east", expiresAt: 102_000 },
    serverNow,
  });
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return offer("offered", 101_000);
  });
  let view = readOffer(offer("open", 100_000), previous);
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(1000);
    const pending = rematch.respond("status");
    await vi.advanceTimersByTimeAsync(1500);
    await pending;
    expect(view.status).toBe("offered");
    const html = renderRematch(rematchProps({ view }));
    expect(html).toContain("残り0秒（目安）");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
    await rematch.respond("accept");
    expect(send.mock.calls.map(([choice]) => choice)).toEqual(["status"]);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each([-30_000, 30_000])(
  "keeps the displayed and effective deadlines aligned after a %i ms wall-clock adjustment",
  async (adjustment) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const offer = {
      rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
      serverNow: 100_000,
    };
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => offer);
    let view = readOffer(offer, previous);
    const rematch = createRematch(
      previous,
      {
        send,
        show: (next) => (view = next),
        start: vi.fn(),
        leave: vi.fn(),
        unauthorized: vi.fn(),
      },
      view,
    );
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(100);
      vi.setSystemTime(Date.now() + adjustment);
      const before = renderRematch(rematchProps({ view }));
      expect(before).toContain("残り1秒（目安）");
      expect(before).not.toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
      await rematch.respond("accept");
      expect(send.mock.calls.filter(([choice]) => choice === "accept")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(900);
      const after = renderRematch(rematchProps({ view }));
      expect(after).toContain("残り0秒（目安）");
      expect(after).toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
      await rematch.respond("accept");
      expect(send.mock.calls.filter(([choice]) => choice === "accept")).toHaveLength(1);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it("sends a lobby decline when the wall clock advances between reading and starting an offer", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const initial = readOffer(
    {
      rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 110_000 },
      serverNow: 100_000,
    },
    previous,
  );
  vi.setSystemTime(130_000);
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
    rematch: { status: "closed" },
    serverNow: 100_000,
  }));
  const leave = vi.fn();
  const rematch = createRematch(
    previous,
    {
      send,
      show: vi.fn(),
      start: vi.fn(),
      leave,
      unauthorized: vi.fn(),
    },
    initial,
  );
  try {
    rematch.begin();
    await rematch.respond("lobby");
    expect(send.mock.calls.map(([choice]) => choice)).toEqual(["decline"]);
    expect(leave).toHaveBeenCalledOnce();
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("retains the initial deadline when the wall clock moves backwards before starting", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const initial = readOffer(
    {
      rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
      serverNow: 100_000,
    },
    previous,
  );
  vi.setSystemTime(70_000);
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
    rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
    serverNow: 100_000,
  }));
  let view = initial;
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(1000);
    const html = renderRematch(rematchProps({ view }));
    expect(html).toContain("残り0秒（目安）");
    expect(html).toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
    await rematch.respond("accept");
    expect(send.mock.calls.every(([choice]) => choice === "status")).toBe(true);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("uses fractional monotonic milliseconds at the consent boundary", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  let elapsed = 0.25;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  const previous = "00000000-0000-0000-0000-000000000001";
  const offer = {
    rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
    serverNow: 100_000,
  };
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => offer);
  let view = readOffer(offer, previous);
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    elapsed = 1000.24;
    const before = renderRematch(rematchProps({ view }));
    expect(before).toContain("残り1秒（目安）");
    expect(before).not.toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
    await rematch.respond("accept");
    expect(send.mock.calls.filter(([choice]) => choice === "accept")).toHaveLength(1);
    elapsed = 1000.25;
    const after = renderRematch(rematchProps({ view }));
    expect(after).toContain("残り0秒（目安）");
    expect(after).toMatch(/<button[^>]*disabled[^>]*>再戦を受ける<\/button>/);
    await rematch.respond("accept");
    expect(send.mock.calls.filter(([choice]) => choice === "accept")).toHaveLength(1);
  } finally {
    rematch.dispose();
    clock.mockRestore();
    vi.useRealTimers();
  }
});

it.each(
  (["lobby", "decline"] as const).flatMap((action) =>
    [false, true].map((update) => ({ action, update })),
  ),
)(
  "sends $action after a forward wall-clock adjustment (status update: $update)",
  async ({ action, update }) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const send = vi.fn(async (choice: RematchChoice): Promise<Record<string, unknown>> =>
      choice === "status"
        ? {
            rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 120_000 },
            serverNow: 101_000,
          }
        : { rematch: { status: "closed" }, serverNow: 101_000 },
    );
    let view: RematchView = { status: "waiting", mode: "east", deadline: 120_000 };
    const leave = vi.fn();
    const rematch = createRematch(
      previous,
      { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
      view,
    );
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(1000);
      vi.setSystemTime(131_000);
      if (update) {
        await rematch.respond("status");
        expect(view.status).toBe("waiting");
        expect(view.deadline).toBe(150_000);
        expect(view.recheck).not.toBe(true);
      }
      await rematch.respond(action);
      expect(send.mock.calls.map(([choice]) => choice)).toEqual(
        update ? ["status", "decline"] : ["decline"],
      );
      if (action === "decline") expect(view.status).toBe("closed");
      expect(leave).toHaveBeenCalledTimes(action === "lobby" ? 1 : 0);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it("allows acceptance before the elapsed deadline after a forward wall-clock adjustment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
    rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 120_000 },
    serverNow: 101_000,
  }));
  let view: RematchView = { status: "offered", mode: "east", deadline: 120_000 };
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(131_000);
    await rematch.respond("accept");
    expect(send.mock.calls.map(([choice]) => choice)).toEqual(["accept"]);
    expect(view.status).toBe("waiting");
    expect(view.deadline).toBe(150_000);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each(["lobby", "decline"] as const)(
  "does not leave or resend %s after a failed request and forward wall-clock adjustment",
  async (action) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const send = vi.fn(async (choice: RematchChoice): Promise<Record<string, unknown>> => {
      if (choice === "decline") throw new Error();
      return {
        rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 120_000 },
        serverNow: 102_000,
      };
    });
    let view: RematchView = { status: "waiting", mode: "east", deadline: 120_000 };
    const leave = vi.fn();
    const rematch = createRematch(
      previous,
      { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
      view,
    );
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(1000);
      vi.setSystemTime(131_000);
      await rematch.respond(action);
      expect(view.status).toBe("unavailable");
      expect(leave).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(view.status).toBe("waiting");
      expect(send.mock.calls.map(([choice]) => choice)).toEqual(["decline", "status"]);
      expect(leave).not.toHaveBeenCalled();
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it("stops accepting at the elapsed deadline after a backward wall-clock adjustment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const send = vi.fn(async (choice: RematchChoice): Promise<Record<string, unknown>> =>
    choice === "accept"
      ? { rematch: { status: "capacity" }, serverNow: 100_999 }
      : {
          rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
          serverNow: 100_999,
        },
  );
  let view: RematchView = { status: "offered", mode: "east", deadline: 101_000 };
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(999);
    vi.setSystemTime(70_999);
    await rematch.respond("accept");
    expect(send.mock.calls.map(([choice]) => choice)).toEqual(["accept"]);
    expect(view.status).toBe("capacity");
    await vi.advanceTimersByTimeAsync(1);
    expect(view.status).toBe("offered");
    await rematch.respond("accept");
    expect(send.mock.calls.filter(([choice]) => choice === "accept")).toHaveLength(1);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("does not revive acceptance from a stale status after a backward wall-clock adjustment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
    rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
    serverNow: 100_000,
  }));
  let view: RematchView = { status: "offered", mode: "east", deadline: 101_000 };
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(71_000);
    await rematch.respond("status");
    expect(view.status).toBe("offered");
    expect(view.deadline).toBe(72_000);
    await rematch.respond("accept");
    expect(send.mock.calls.map(([choice]) => choice)).toEqual(["status", "status"]);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("does not extend a known settlement cutoff after a backward wall-clock adjustment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const send = vi.fn(async (): Promise<Record<string, unknown>> => ({
    rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 101_000 },
    serverNow: 100_000,
  }));
  let view: RematchView = { status: "waiting", mode: "east", deadline: 101_000 };
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(500);
    vi.setSystemTime(70_500);
    await vi.advanceTimersByTimeAsync(10_499);
    expect(view.recheck).not.toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(view.recheck).toBe(true);
    const count = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    await rematch.respond("decline");
    expect(send).toHaveBeenCalledTimes(count);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("does not extend the unknown-deadline retry window after a backward wall-clock adjustment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const send = vi.fn(async (): Promise<Record<string, unknown>> => {
    throw new Error();
  });
  const rematch = createRematch("00000000-0000-0000-0000-000000000001", {
    send,
    show: vi.fn(),
    start: vi.fn(),
    leave: vi.fn(),
    unauthorized: vi.fn(),
  });
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(1000);
    vi.setSystemTime(71_000);
    await vi.advanceTimersByTimeAsync(69_000);
    expect(send).toHaveBeenCalledTimes(71);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(71);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each(["waiting", "waiting-open", "uncertain", "uncertain-open", "accepted-expired"] as const)(
  "allows only manual status after the settlement grace for %s",
  async (kind) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const next = "00000000-0000-0000-0000-000000000002";
    const expired = { rematch: { status: "expired" }, serverNow: 101_000 };
    const send = vi.fn(
      async (choice: RematchChoice, _signal: AbortSignal): Promise<Record<string, unknown>> => {
        if (choice === "accept") {
          if (kind === "uncertain" || kind === "uncertain-open") throw new Error();
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return expired;
      },
    );
    const entered = vi.fn();
    const start = vi.fn((id: string, room: unknown, mode: string | null) => {
      const value = room as { seat: string; mode: string };
      if (value.seat !== "B" || value.mode !== mode) throw new Error();
      entered(id, room, mode);
    });
    const leave = vi.fn();
    let view: RematchView = {
      status: kind === "waiting" || kind === "waiting-open" ? "waiting" : "offered",
      mode: "east",
      deadline: 101_000,
    };
    const rematch = createRematch(
      previous,
      {
        send,
        show: (next) => (view = next),
        start,
        leave,
        unauthorized: vi.fn(),
      },
      kind === "uncertain-open" ? undefined : view,
    );
    try {
      if (kind === "uncertain-open")
        send.mockResolvedValueOnce({
          rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
          serverNow: 100_000,
        });
      rematch.begin();
      if (kind === "uncertain-open") await vi.advanceTimersByTimeAsync(0);
      if (kind === "uncertain" || kind === "uncertain-open") await rematch.respond("accept");
      if (kind === "waiting-open" || kind === "uncertain-open") {
        send.mockResolvedValueOnce({
          rematch: { status: "open", roomId: previous, mode: "east", expiresAt: 101_000 },
          serverNow: 100_000,
        });
        await rematch.respond("status");
        expect(view.status).toBe("open");
      }
      if (kind === "accepted-expired") {
        const pending = rematch.respond("accept");
        await vi.advanceTimersByTimeAsync(1500);
        await pending;
      }
      await vi.advanceTimersByTimeAsync(kind === "accepted-expired" ? 9499 : 10_999);
      expect(view.status).toBe("checking");
      await vi.advanceTimersByTimeAsync(kind === "accepted-expired" ? 501 : 1);
      expect(view.status).toBe("expired");
      const html = renderRematch(rematchProps({ view }));
      expect(html).toContain(">状況を更新</button>");
      expect(html).toContain(">ロビーに戻る</button>");
      expect(html).not.toContain(">辞退する</button>");
      expect(html).not.toContain(">再戦する</button>");
      expect(html).not.toContain(">再戦を受ける</button>");
      const busy = renderRematch(rematchProps({ view, busy: true }));
      for (const label of ["状況を更新", "ロビーに戻る"])
        expect(busy).toMatch(new RegExp(`<button[^>]*disabled[^>]*>${label}</button>`));
      expect(view.mode).toBe("east");
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      await rematch.respond("accept");
      await rematch.respond("decline");
      expect(send).toHaveBeenCalledTimes(count);

      send.mockRejectedValueOnce(new Error());
      await rematch.respond("status");
      send.mockResolvedValueOnce({ rematch: { status: "started", roomId: previous } });
      await rematch.respond("status");
      send.mockResolvedValueOnce({
        rematch: { status: "offered", roomId: previous, mode: "half", expiresAt: 132_000 },
        serverNow: 131_000,
      });
      await rematch.respond("status");
      send.mockResolvedValueOnce(expired);
      await rematch.respond("status");
      send.mockResolvedValueOnce({
        rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 132_000 },
        serverNow: 131_000,
      });
      await rematch.respond("status");
      for (const room of [
        { seat: "A", mode: "east" },
        { seat: "B", mode: "half" },
      ]) {
        send.mockResolvedValueOnce({ rematch: { status: "started", roomId: next }, room });
        await rematch.respond("status");
      }
      expect(entered).not.toHaveBeenCalled();
      expect(renderRematch(rematchProps({ view }))).toContain(">状況を更新</button>");
      await rematch.respond("accept");
      await rematch.respond("decline");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count + 7);

      const room = { seat: "B", mode: "east" };
      send.mockResolvedValueOnce({ rematch: { status: "started", roomId: next }, room });
      await rematch.respond("status");
      expect(entered).toHaveBeenCalledOnce();
      expect(start).toHaveBeenLastCalledWith(next, room, "east");
      await rematch.respond("lobby");
      expect(leave).toHaveBeenCalledOnce();
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each([
  ["open", true, false],
  ["open", false, false],
  ["offered", true, false],
  ["offered", false, false],
  ["open", true, true],
  ["open", false, true],
] as const)(
  "keeps %s expiry terminal (initial=%s, capacity=%s)",
  async (status, hasInitial, capacity) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const send = vi.fn(async (choice: RematchChoice): Promise<Record<string, unknown>> =>
      choice === "accept"
        ? { rematch: { status: "capacity" }, serverNow: 100_000 }
        : { rematch: { status: "expired" }, serverNow: 101_000 },
    );
    let view: RematchView = { status, mode: "east", deadline: 101_000 };
    const rematch = createRematch(
      previous,
      {
        send,
        show: (next) => (view = next),
        start: vi.fn(),
        leave: vi.fn(),
        unauthorized: vi.fn(),
      },
      hasInitial ? view : undefined,
    );
    try {
      if (!hasInitial)
        send.mockResolvedValueOnce({
          rematch: { status, roomId: previous, mode: "east", expiresAt: 101_000 },
          serverNow: 100_000,
        });
      rematch.begin();
      if (!hasInitial) await vi.advanceTimersByTimeAsync(0);
      expect(view.status).toBe(status);
      if (capacity) {
        await rematch.respond("accept");
        expect(view.status).toBe("capacity");
      }
      await vi.advanceTimersByTimeAsync(capacity ? 1000 : 11_000);
      expect(view.status).toBe("expired");
      expect(renderRematch(rematchProps({ view }))).not.toContain(">状況を更新</button>");
      const count = send.mock.calls.length;
      await rematch.respond("status");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["lobby", "dispose"] as const)("ignores a late recheck after %s", async (action) => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const send = vi.fn(
    async (_choice: RematchChoice, _signal: AbortSignal): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow: 101_000,
    }),
  );
  const start = vi.fn();
  const leave = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    "00000000-0000-0000-0000-000000000001",
    {
      send,
      show: vi.fn(),
      start,
      leave,
      unauthorized: vi.fn(),
    },
    { status: "waiting", mode: "east", deadline: 101_000 },
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(11_000);
    let finish!: (value: Record<string, unknown>) => void;
    let signal!: AbortSignal;
    send.mockImplementationOnce((_choice, current) => {
      signal = current;
      return new Promise((resolve) => (finish = resolve));
    });
    const pending = rematch.respond("status");
    expect(signal.aborted).toBe(false);
    if (action === "lobby") await rematch.respond("lobby");
    else rematch.dispose();
    expect(signal.aborted).toBe(true);
    finish({ rematch: { status: "started", roomId: "00000000-0000-0000-0000-000000000002" } });
    await pending;
    expect(start).not.toHaveBeenCalled();
    expect(leave).toHaveBeenCalledTimes(action === "lobby" ? 1 : 0);
    const count = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(count);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each([false, true])(
  "allows a manual status after an initially unknown vote expires (open=%s)",
  async (open) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const send = vi.fn(async (): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow: 100_000,
    }));
    let view: RematchView = { status: "checking", mode: null, deadline: null };
    const rematch = createRematch(previous, {
      send,
      show: (next) => (view = next),
      start: vi.fn(),
      leave: vi.fn(),
      unauthorized: vi.fn(),
    });
    try {
      rematch.begin();
      if (open) {
        await vi.advanceTimersByTimeAsync(0);
        expect(view.status).toBe("checking");
        send.mockResolvedValueOnce({
          rematch: { status: "open", roomId: previous, mode: "east", expiresAt: 101_000 },
          serverNow: 100_000,
        });
        await rematch.respond("status");
        expect(view.status).toBe("open");
      }
      await vi.advanceTimersByTimeAsync(open ? 9999 : 10_000);
      if (open) {
        expect(view.status).toBe("checking");
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(view.status).toBe("expired");
      expect(renderRematch(rematchProps({ view }))).toContain(">状況を更新</button>");
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
      await rematch.respond("status");
      expect(send).toHaveBeenCalledTimes(count + 1);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(
  [400, 403, 405, 413, 415, 429].flatMap((status) =>
    [true, false].map((initial) => ({ status, initial })),
  ),
)(
  "pre-admission rejection $status ends without a manual recheck (initial=$initial)",
  async ({ status, initial }) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const offer = {
      rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
      serverNow: 100_000,
    };
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow: 101_000,
    }));
    let view: RematchView = { status: "offered", mode: "east", deadline: 101_000 };
    let error = "";
    const leave = vi.fn();
    const rematch = createRematch(
      previous,
      {
        send,
        show: (next, _busy, message) => {
          view = next;
          error = message;
        },
        start: vi.fn(),
        leave,
        unauthorized: vi.fn(),
      },
      initial ? view : undefined,
    );
    try {
      if (!initial) send.mockResolvedValueOnce(offer);
      rematch.begin();
      if (!initial) await vi.advanceTimersByTimeAsync(0);
      expect(view.status).toBe("offered");
      send.mockRejectedValueOnce(new Response(null, { status }));
      await rematch.respond("accept");
      expect(view.status).toBe("unavailable");
      if (status === 429) expect(error).toContain("少し待って");
      await vi.advanceTimersByTimeAsync(1000);
      expect(view.status).toBe("checking");
      if (status === 429) expect(error).toContain("少し待って");
      await vi.advanceTimersByTimeAsync(9999);
      expect(view.status).toBe("checking");
      await vi.advanceTimersByTimeAsync(1);
      expect(view.status).toBe("expired");
      expect(view.recheck).toBeUndefined();
      expect(renderRematch(rematchProps({ view }))).not.toContain(">状況を更新</button>");
      const count = send.mock.calls.length;
      await rematch.respond("status");
      await rematch.respond("accept");
      await rematch.respond("decline");
      await vi.advanceTimersByTimeAsync(20_000);
      await rematch.respond("lobby");
      expect(send).toHaveBeenCalledTimes(count);
      expect(leave).toHaveBeenCalledOnce();
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["waiting", "unknown", "response-lost"] as const)(
  "preserves %s vote history after a later 429",
  async (history) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const next = "00000000-0000-0000-0000-000000000002";
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow: 101_000,
    }));
    let view: RematchView = {
      status: history === "waiting" ? "waiting" : history === "unknown" ? "checking" : "offered",
      mode: "east",
      deadline: 101_000,
    };
    const start = vi.fn();
    const rematch = createRematch(
      previous,
      { send, show: (next) => (view = next), start, leave: vi.fn(), unauthorized: vi.fn() },
      view,
    );
    try {
      rematch.begin();
      if (history === "response-lost") {
        send.mockRejectedValueOnce(new Error());
        await rematch.respond("accept");
      }
      send.mockResolvedValueOnce({
        rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: 101_000 },
        serverNow: 100_000,
      });
      await rematch.respond("status");
      expect(view.status).toBe("offered");
      send.mockRejectedValueOnce(new Response(null, { status: 429 }));
      await rematch.respond("accept");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(view.status).toBe("expired");
      expect(view.recheck).toBe(true);
      expect(renderRematch(rematchProps({ view }))).toContain(">状況を更新</button>");
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      await rematch.respond("accept");
      await rematch.respond("decline");
      expect(send).toHaveBeenCalledTimes(count);
      send.mockResolvedValueOnce({ rematch: { status: "started", roomId: next }, room: {} });
      await rematch.respond("status");
      expect(start).toHaveBeenCalledWith(next, {}, "east");
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each([409, 503, "network"] as const)(
  "retains a manual recheck after ambiguous %s accept failure",
  async (failure) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow: 101_000,
    }));
    let view: RematchView = { status: "offered", mode: "east", deadline: 101_000 };
    const rematch = createRematch(
      "00000000-0000-0000-0000-000000000001",
      {
        send,
        show: (next) => (view = next),
        start: vi.fn(),
        leave: vi.fn(),
        unauthorized: vi.fn(),
      },
      view,
    );
    try {
      rematch.begin();
      send.mockRejectedValueOnce(
        typeof failure === "number" ? new Response(null, { status: failure }) : new Error(),
      );
      await rematch.respond("accept");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(view.status).toBe("expired");
      expect(view.recheck).toBe(true);
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
      await rematch.respond("status");
      expect(send).toHaveBeenCalledTimes(count + 1);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it("permits an explicit retry after 429 without automatically resending consent", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const offer = (status: "offered" | "waiting") => ({
    rematch: { status, roomId: previous, mode: "east", expiresAt: 101_000 },
    serverNow: 100_000,
  });
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
    rematch: { status: "expired" },
    serverNow: 101_000,
  }));
  let view: RematchView = { status: "offered", mode: "east", deadline: 101_000 };
  let error = "";
  const rematch = createRematch(
    previous,
    {
      send,
      show: (next, _busy, message) => {
        view = next;
        error = message;
      },
      start: vi.fn(),
      leave: vi.fn(),
      unauthorized: vi.fn(),
    },
    view,
  );
  try {
    rematch.begin();
    send.mockRejectedValueOnce(new Response(null, { status: 429 }));
    await rematch.respond("accept");
    expect(error).toContain("少し待って");
    send.mockResolvedValueOnce(offer("offered"));
    await rematch.respond("status");
    expect(error).toBe("");
    send.mockResolvedValueOnce(offer("waiting"));
    await rematch.respond("accept");
    expect(view.status).toBe("waiting");
    await vi.advanceTimersByTimeAsync(11_000);
    expect(view.recheck).toBe(true);
    expect(send.mock.calls.filter(([choice]) => choice === "accept")).toHaveLength(2);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each(
  (["waiting", "open"] as const).flatMap((status) =>
    (["expired-first", "always-fails"] as const).flatMap((sequence) =>
      (["503", "network", "timeout", "429"] as const).map((failure) => ({
        status,
        sequence,
        failure,
      })),
    ),
  ),
)("stops after the last grace status fails ($status, $sequence, $failure)", async (scenario) => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const send = vi.fn(
    async (_choice: RematchChoice, signal: AbortSignal): Promise<Record<string, unknown>> => {
      if (scenario.sequence === "expired-first" && Date.now() < 111_000)
        return { rematch: { status: "expired" }, serverNow: 101_000 };
      if (scenario.failure === "timeout")
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error()), { once: true }),
        );
      if (scenario.failure === "network") throw new Error();
      throw new Response(null, { status: Number(scenario.failure) });
    },
  );
  let view: RematchView = { status: scenario.status, mode: "east", deadline: 101_000 };
  const leave = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    "00000000-0000-0000-0000-000000000001",
    { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(view.recheck).toBe(true);
    const html = renderRematch(rematchProps({ view }));
    expect(html).toContain(">状況を更新</button>");
    expect(html).toContain(">ロビーに戻る</button>");
    expect(html).not.toContain(">辞退する</button>");
    expect(html).not.toContain(">再戦する</button>");
    const finalCount = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(4000);
    await rematch.respond("accept");
    await rematch.respond("decline");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(finalCount);
    send.mockRejectedValueOnce(new Error());
    await rematch.respond("status");
    expect(view.recheck).toBe(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(finalCount + 1);
    await rematch.respond("lobby");
    expect(leave).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(finalCount + 1);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each(["after-initial", "at-cutoff", "delayed-at-cutoff"] as const)(
  "stops after an initially expired status when later checks fail or stall (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const times: number[] = [];
    let pendingSignal: AbortSignal | undefined;
    const send = vi.fn(
      async (_choice: RematchChoice, signal: AbortSignal): Promise<Record<string, unknown>> => {
        times.push(Date.now());
        if (Date.now() === 100_000 || (scenario !== "after-initial" && Date.now() < 110_000))
          return { rematch: { status: "expired" }, serverNow: 100_000 };
        if (scenario === "delayed-at-cutoff" && Date.now() === 110_000) {
          pendingSignal = signal;
          return new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => reject(new Error()), { once: true }),
          );
        }
        throw new Response(null, { status: 503 });
      },
    );
    let view: RematchView = { status: "checking", mode: null, deadline: null };
    const leave = vi.fn(() => rematch.dispose());
    const rematch = createRematch("00000000-0000-0000-0000-000000000001", {
      send,
      show: (next) => (view = next),
      start: vi.fn(),
      leave,
      unauthorized: vi.fn(),
    });
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(9999);
      expect(view.recheck).not.toBe(true);
      expect(times.slice(0, 2)).toEqual([100_000, 102_000]);
      if (scenario !== "after-initial")
        expect(times).toEqual([100_000, 102_000, 104_000, 106_000, 108_000]);
      await vi.advanceTimersByTimeAsync(1);
      expect(times.at(-1)).toBe(110_000);
      expect(view.recheck).toBe(true);
      const html = renderRematch(rematchProps({ view }));
      expect(html).toContain(">状況を更新</button>");
      expect(html).toContain(">ロビーに戻る</button>");
      expect(html).not.toContain(">辞退する</button>");
      expect(html).not.toContain(">再戦する</button>");
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(1000);
      await rematch.respond("accept");
      await rematch.respond("decline");
      expect(send).toHaveBeenCalledTimes(count);
      await rematch.respond("status");
      expect(send).toHaveBeenCalledTimes(count + 1);
      if (pendingSignal) expect(pendingSignal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(5000);
      await rematch.respond("lobby");
      expect(leave).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(count + 1);
      expect(send.mock.calls.every(([choice]) => choice === "status")).toBe(true);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["open", "offered", "waiting"] as const)(
  "uses the delayed initial %s deadline for the final status",
  async (status) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const times: number[] = [];
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => {
      times.push(Date.now());
      if (times.length === 1) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return {
          rematch: { status, roomId: previous, mode: "east", expiresAt: 159_900 },
          serverNow: 100_000,
        };
      }
      throw new Response(null, { status: 503 });
    });
    let view: RematchView = { status: "checking", mode: null, deadline: null };
    const leave = vi.fn(() => rematch.dispose());
    const rematch = createRematch(previous, {
      send,
      show: (next) => (view = next),
      start: vi.fn(),
      leave,
      unauthorized: vi.fn(),
    });
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(2000);
      expect(view.status).toBe(status);
      expect(view.deadline).toBe(161_900);
      await vi.advanceTimersByTimeAsync(68_900);
      const count = send.mock.calls.length;
      await rematch.respond("accept");
      expect(send).toHaveBeenCalledTimes(count);
      expect(view.recheck).not.toBe(true);
      expect(times.at(-1)).toBe(170_900);
      await vi.advanceTimersByTimeAsync(999);
      expect(view.recheck).not.toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(times.at(-1)).toBe(171_900);
      expect(view.recheck).toBe(true);
      const html = renderRematch(rematchProps({ view }));
      expect(html).toContain(">状況を更新</button>");
      expect(html).toContain(">ロビーに戻る</button>");
      expect(html).not.toContain(">辞退する</button>");
      expect(html).not.toContain(">再戦する</button>");
      expect(html).not.toContain(">再戦を受ける</button>");
      const finalCount = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000);
      await rematch.respond("accept");
      await rematch.respond("decline");
      expect(send).toHaveBeenCalledTimes(finalCount);
      await rematch.respond("status");
      await rematch.respond("lobby");
      expect(leave).toHaveBeenCalledOnce();
      expect(send).toHaveBeenCalledTimes(finalCount + 1);
      expect(send.mock.calls.every(([choice]) => choice === "status")).toBe(true);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it("retains the unavailable retry window when no deadline was ever received", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => {
    throw new Error();
  });
  const rematch = createRematch("00000000-0000-0000-0000-000000000001", {
    send,
    show: vi.fn(),
    start: vi.fn(),
    leave: vi.fn(),
    unauthorized: vi.fn(),
  });
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(11_000);
    const count = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(send).toHaveBeenCalledTimes(count + 1);
    await vi.advanceTimersByTimeAsync(58_000);
    const finalCount = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(finalCount);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each(["waiting", "expired", "started", "cancel"] as const)(
  "handles a status response crossing the grace boundary (%s)",
  async (result) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const next = "00000000-0000-0000-0000-000000000002";
    let finish!: (reply: Record<string, unknown>) => void;
    let signal!: AbortSignal;
    const send = vi.fn(
      async (_choice: RematchChoice, current: AbortSignal): Promise<Record<string, unknown>> => {
        if (Date.now() < 109_000) return { rematch: { status: "expired" }, serverNow: 101_000 };
        signal = current;
        return new Promise((resolve) => (finish = resolve));
      },
    );
    let view: RematchView = { status: "waiting", mode: "east", deadline: 101_000 };
    const start = vi.fn(() => rematch.dispose());
    const leave = vi.fn(() => rematch.dispose());
    const rematch = createRematch(
      previous,
      { send, show: (value) => (view = value), start, leave, unauthorized: vi.fn() },
      view,
    );
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(signal.aborted).toBe(false);
      expect(view.recheck).toBe(true);
      expect(renderRematch(rematchProps({ view }))).not.toContain(">辞退する</button>");
      const count = send.mock.calls.length;
      await rematch.respond("decline");
      expect(send).toHaveBeenCalledTimes(count);
      if (result === "cancel") {
        await rematch.respond("lobby");
        expect(signal.aborted).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(1000);
      finish(
        result === "waiting"
          ? {
              rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 161_000 },
              serverNow: 101_000,
            }
          : result === "expired"
            ? { rematch: { status: "expired" }, serverNow: 101_000 }
            : { rematch: { status: "started", roomId: next }, room: {} },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(start).toHaveBeenCalledTimes(result === "started" ? 1 : 0);
      expect(leave).toHaveBeenCalledTimes(result === "cancel" ? 1 : 0);
      if (result === "waiting" || result === "expired") {
        expect(view.recheck).toBe(true);
        await rematch.respond("accept");
        await rematch.respond("decline");
      }
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["open", "waiting", "uncertain"] as const)(
  "treats closed as terminal after a failed final status (%s)",
  async (history) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => {
      throw new Response(null, { status: 503 });
    });
    let view: RematchView = { status: "checking", mode: null, deadline: null };
    const start = vi.fn();
    const leave = vi.fn(() => rematch.dispose());
    const rematch = createRematch(previous, {
      send,
      show: (next) => (view = next),
      start,
      leave,
      unauthorized: vi.fn(),
    });
    try {
      send.mockResolvedValueOnce({
        rematch: {
          status: history === "waiting" ? "waiting" : "open",
          roomId: previous,
          mode: "east",
          expiresAt: 101_000,
        },
        serverNow: 100_000,
      });
      rematch.begin();
      await vi.advanceTimersByTimeAsync(0);
      if (history === "uncertain") await rematch.respond("accept");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(view.recheck).toBe(true);
      const count = send.mock.calls.length;
      send.mockResolvedValueOnce({ rematch: { status: "closed" }, serverNow: 111_000 });
      await rematch.respond("status");
      expect(view).toEqual({ status: "closed", mode: null, deadline: null });
      const html = renderRematch(rematchProps({ view }));
      expect(html).toContain("再戦の受付は終了しました");
      expect(html).toContain(">ロビーに戻る</button>");
      for (const label of ["状況を更新", "辞退する", "再戦する", "再戦を受ける"])
        expect(html).not.toContain(`>${label}</button>`);
      await rematch.respond("status");
      await rematch.respond("accept");
      await rematch.respond("decline");
      await vi.advanceTimersByTimeAsync(20_000);
      await rematch.respond("lobby");
      expect(send).toHaveBeenCalledTimes(count + 1);
      expect(start).not.toHaveBeenCalled();
      expect(leave).toHaveBeenCalledOnce();
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["capacity", "uncertain", "resume"] as const)(
  "keeps the known cutoff after %s and a failed final status",
  async (history) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const offer = (status: "offered" | "waiting") => ({
      rematch: { status, roomId: previous, mode: "east", expiresAt: 101_000 },
      serverNow: 100_000,
    });
    const send = vi.fn(async (choice: RematchChoice): Promise<Record<string, unknown>> => {
      if (choice === "accept" && history === "capacity") return { rematch: { status: "capacity" } };
      throw new Error();
    });
    let view: RematchView = { status: "offered", mode: "east", deadline: 101_000 };
    const rematch = createRematch(
      previous,
      {
        send,
        show: (next) => (view = next),
        start: vi.fn(),
        leave: vi.fn(),
        unauthorized: vi.fn(),
      },
      history === "resume" ? undefined : view,
    );
    try {
      if (history === "resume") send.mockResolvedValueOnce(offer("waiting"));
      rematch.begin();
      if (history === "resume") await vi.advanceTimersByTimeAsync(0);
      else await rematch.respond("accept");
      if (history === "uncertain") {
        send.mockResolvedValueOnce(offer("offered"));
        await rematch.respond("status");
      }
      await vi.advanceTimersByTimeAsync(11_000);
      expect(view.recheck).toBe(true);
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(send).toHaveBeenCalledTimes(count);
      send.mockResolvedValueOnce({ rematch: { status: "expired" }, serverNow: 101_000 });
      await rematch.respond("status");
      expect(view.status).toBe("expired");
      expect(!!view.recheck).toBe(history !== "capacity");
      await rematch.respond("accept");
      await rematch.respond("decline");
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count + 1);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(["status", "lobby"] as const)(
  "uses the first expired server time after a suspended clock (%s)",
  async (action) => {
    vi.useFakeTimers();
    const base = 1_760_000_000_000;
    vi.setSystemTime(base);
    let elapsed = 100;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const previous = "00000000-0000-0000-0000-000000000001";
    const next = "00000000-0000-0000-0000-000000000002";
    let serverNow = base;
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow,
    }));
    let view: RematchView = { status: "checking", mode: null, deadline: null };
    const leave = vi.fn(() => rematch.dispose());
    const start = vi.fn();
    const rematch = createRematch(previous, {
      send,
      show: (value) => (view = value),
      start,
      leave,
      unauthorized: vi.fn(),
    });
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(0);
      expect(view.status).toBe("checking");
      if (action === "lobby") await rematch.respond("lobby");
      vi.setSystemTime(base + 13_000);
      elapsed += 2000;
      serverNow = base + 15_000;
      await vi.advanceTimersByTimeAsync(2000);
      if (action === "lobby") {
        expect(leave).toHaveBeenCalledOnce();
      } else {
        expect(view.recheck).toBe(true);
        const html = renderRematch(rematchProps({ view }));
        expect(html).toContain(">状況を更新</button>");
        expect(html).toContain(">ロビーに戻る</button>");
      }
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
      if (action === "status") {
        const room = { seat: "B", mode: "east" };
        send.mockResolvedValueOnce({ rematch: { status: "started", roomId: next }, room });
        await rematch.respond("status");
        expect(start).toHaveBeenCalledWith(next, room, null);
      }
      expect(send.mock.calls.every(([choice]) => choice === "status" || choice === "decline")).toBe(
        true,
      );
    } finally {
      rematch.dispose();
      clock.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each(["stale", "failure", "late", "late-started"] as const)(
  "does not extend a cutoff established by the first expired status (%s)",
  async (scenario) => {
    vi.useFakeTimers();
    const base = 1_760_000_000_000;
    vi.setSystemTime(base);
    const previous = "00000000-0000-0000-0000-000000000001";
    const next = "00000000-0000-0000-0000-000000000002";
    const stale = {
      rematch: { status: "offered", roomId: previous, mode: "east", expiresAt: base + 60_000 },
      serverNow: base + 8000,
    };
    let serverNow = base;
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow,
    }));
    let view: RematchView = { status: "checking", mode: null, deadline: null };
    const start = vi.fn();
    const rematch = createRematch(previous, {
      send,
      show: (value) => (view = value),
      start,
      leave: vi.fn(),
      unauthorized: vi.fn(),
    });
    try {
      rematch.begin();
      await vi.advanceTimersByTimeAsync(0);
      serverNow = base + 8000;
      await vi.advanceTimersByTimeAsync(3000);
      let finish!: (reply: Record<string, unknown>) => void;
      if (scenario === "late" || scenario === "late-started")
        send.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      else if (scenario === "failure") send.mockRejectedValueOnce(new Error());
      else send.mockResolvedValueOnce(stale);
      const pending = rematch.respond("status");
      if (scenario !== "late" && scenario !== "late-started") await pending;
      if (scenario === "stale") {
        const count = send.mock.calls.length;
        await rematch.respond("accept");
        expect(send).toHaveBeenCalledTimes(count);
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(view.recheck).toBe(true);
      if (scenario === "late" || scenario === "late-started") {
        const room = { seat: "B", mode: "east" };
        finish(
          scenario === "late" ? stale : { rematch: { status: "started", roomId: next }, room },
        );
        await pending;
        expect(view.recheck).toBe(true);
        if (scenario === "late-started") expect(start).toHaveBeenCalledWith(next, room, null);
      }
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it.each(
  ["scheduled", "pending", "lobby"].flatMap((kind) => [0, 0.25].map((lag) => ({ kind, lag }))),
)("honors the fractional cutoff for $kind (extra fraction: $lag)", async ({ kind, lag }) => {
  vi.useFakeTimers();
  const base = 1_760_000_000_000;
  vi.setSystemTime(base);
  const clock = vi.spyOn(performance, "now").mockImplementation(() => {
    const passed = Date.now() - base;
    return 12_345.4 + passed - (passed >= 4000 ? lag : 0);
  });
  const previous = "00000000-0000-0000-0000-000000000001";
  const send = vi.fn(
    async (_choice: RematchChoice, signal: AbortSignal): Promise<Record<string, unknown>> => {
      if (kind === "pending" && Date.now() - base >= 4000)
        return new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new Error()), { once: true }),
        );
      return { rematch: { status: "expired" }, serverNow: base + 65_000 };
    },
  );
  let view = readOffer(
    {
      rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: base + 60_000 },
      serverNow: base,
    },
    previous,
  );
  const leave = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    previous,
    { send, show: (value) => (view = value), start: vi.fn(), leave, unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await rematch.respond(kind === "lobby" ? "lobby" : "status");
    await vi.advanceTimersByTimeAsync(4999);
    expect(view.recheck).not.toBe(true);
    expect(leave).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    if (lag) {
      expect(view.recheck).not.toBe(true);
      expect(leave).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    if (kind === "lobby") expect(leave).toHaveBeenCalledOnce();
    else expect(view.recheck).toBe(true);
    const count = send.mock.calls.length;
    if (kind === "pending") await rematch.respond("lobby");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(count);
  } finally {
    rematch.dispose();
    clock.mockRestore();
    vi.useRealTimers();
  }
});

it.each(
  [0.1, 0.9].flatMap((fraction) =>
    [69_999, 70_000, 70_001].flatMap((slept) =>
      [false, true].flatMap((copy) =>
        (["status", "lobby"] as const).map((action) => ({ fraction, slept, copy, action })),
      ),
    ),
  ),
)(
  "settles server-corrected fractional grace ($fraction, $slept, copy: $copy, $action)",
  async ({ fraction, slept, copy, action }) => {
    vi.useFakeTimers();
    const base = 1_760_000_000_000;
    vi.setSystemTime(base);
    let elapsed = fraction;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const previous = "00000000-0000-0000-0000-000000000001";
    let serverNow = base + slept;
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow,
    }));
    const offer = readOffer(
      {
        rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: base + 60_000 },
        serverNow: base,
      },
      previous,
    );
    let view = copy ? { ...offer } : offer;
    const leave = vi.fn(() => rematch.dispose());
    const rematch = createRematch(
      previous,
      { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
      view,
    );
    try {
      rematch.begin();
      await rematch.respond(action);
      expect(send.mock.calls.map(([choice]) => choice)).toEqual([
        action === "lobby" ? "decline" : "status",
      ]);
      if (slept === 69_999) {
        expect(view.status).toBe("checking");
        expect(leave).not.toHaveBeenCalled();
        elapsed = fraction + 0.999;
        await rematch.respond("status");
        expect(view.status).toBe("checking");
        expect(leave).not.toHaveBeenCalled();
        elapsed = fraction + 1;
        serverNow = base + 70_000;
        await rematch.respond("status");
      }
      if (action === "lobby") {
        expect(leave).toHaveBeenCalledOnce();
      } else {
        expect(view.recheck).toBe(true);
        expect(leave).not.toHaveBeenCalled();
      }
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(send).toHaveBeenCalledTimes(count);
    } finally {
      rematch.dispose();
      clock.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([
  { status: "expired", delay: 1 },
  { status: "expired", delay: 1.001 },
  { status: "started", delay: 1.001 },
] as const)(
  "handles a delayed $status reply at the server-corrected fractional grace cutoff ($delay)",
  async ({ status, delay }) => {
    vi.useFakeTimers();
    const base = 1_760_000_000_000;
    vi.setSystemTime(base);
    let elapsed = 0.1;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const previous = "00000000-0000-0000-0000-000000000001";
    const next = "00000000-0000-0000-0000-000000000002";
    const expired = { rematch: { status: "expired" }, serverNow: base + 69_999 };
    let finish!: (reply: Record<string, unknown>) => void;
    const send = vi
      .fn(
        (_choice: RematchChoice): Promise<Record<string, unknown>> =>
          new Promise((resolve) => (finish = resolve)),
      )
      .mockResolvedValueOnce(expired);
    const initial = readOffer(
      {
        rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: base + 60_000 },
        serverNow: base,
      },
      previous,
    );
    const leave = vi.fn();
    const start = vi.fn();
    const rematch = createRematch(
      previous,
      { send, show: vi.fn(), start, leave, unauthorized: vi.fn() },
      { ...initial },
    );
    try {
      rematch.begin();
      await rematch.respond("status");
      const pending = rematch.respond("lobby");
      elapsed = 0.1 + delay;
      const room = { seat: "B", mode: "east" };
      finish(status === "expired" ? expired : { rematch: { status, roomId: next }, room });
      await pending;
      expect(send.mock.calls.map(([choice]) => choice)).toEqual(["status", "decline"]);
      if (status === "expired") {
        expect(leave).toHaveBeenCalledOnce();
        expect(start).not.toHaveBeenCalled();
      } else {
        expect(start).toHaveBeenCalledWith(next, room, "east");
        expect(leave).not.toHaveBeenCalled();
      }
    } finally {
      rematch.dispose();
      clock.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each(
  [65_000, 70_000, 75_000].flatMap((slept) =>
    [true, false].flatMap((initial) =>
      (["status", "lobby"] as const).map((action) => ({ slept, initial, action })),
    ),
  ),
)(
  "limits the grace after a suspended monotonic clock ($slept, $initial, $action)",
  async ({ slept, initial, action }) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const previous = "00000000-0000-0000-0000-000000000001";
    const offer = {
      rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 160_000 },
      serverNow: 100_000,
    };
    let resumedAt = 0;
    const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
      rematch: { status: "expired" },
      serverNow: 100_000 + slept + Math.floor(performance.now() - resumedAt),
    }));
    let view: RematchView = initial
      ? readOffer(offer, previous)
      : { status: "checking", mode: null, deadline: null };
    const leave = vi.fn(() => rematch.dispose());
    const rematch = createRematch(
      previous,
      { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
      initial ? view : undefined,
    );
    try {
      if (!initial) send.mockResolvedValueOnce(offer);
      rematch.begin();
      if (!initial) await vi.advanceTimersByTimeAsync(0);
      expect(view.status).toBe("waiting");
      resumedAt = performance.now();
      vi.setSystemTime(initial ? 70_000 : 300_000);
      const before = send.mock.calls.length;
      await rematch.respond(action);
      expect(send.mock.calls[before]?.[0]).toBe(action === "lobby" ? "decline" : "status");
      if (slept === 65_000) {
        expect(view.status).toBe("checking");
        expect(leave).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(4999);
        expect(view.status).toBe("checking");
        expect(leave).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
      }
      if (action === "lobby") {
        expect(leave).toHaveBeenCalledOnce();
      } else {
        expect(view.recheck).toBe(true);
        expect(renderRematch(rematchProps({ view }))).toContain(">状況を更新</button>");
        expect(leave).not.toHaveBeenCalled();
      }
      const count = send.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      await rematch.respond("accept");
      await rematch.respond("decline");
      expect(send).toHaveBeenCalledTimes(count);
      expect(send.mock.calls.every(([choice]) => choice !== "accept")).toBe(true);
    } finally {
      rematch.dispose();
      vi.useRealTimers();
    }
  },
);

it("does not extend a server-corrected cutoff after a stale offer or failed status", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const offer = {
    rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 160_000 },
    serverNow: 100_000,
  };
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => ({
    rematch: { status: "expired" },
    serverNow: 165_000 + Math.floor(performance.now()),
  }));
  let view = readOffer(offer, previous);
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await rematch.respond("status");
    expect(view.status).toBe("checking");
    await vi.advanceTimersByTimeAsync(1000);
    send.mockResolvedValueOnce({ ...offer, rematch: { ...offer.rematch, status: "offered" } });
    await rematch.respond("status");
    const count = send.mock.calls.length;
    await rematch.respond("accept");
    expect(send).toHaveBeenCalledTimes(count);
    send.mockRejectedValueOnce(new Error());
    await rematch.respond("status");
    await vi.advanceTimersByTimeAsync(3999);
    expect(view.recheck).not.toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(view.recheck).toBe(true);
    const finalCount = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(finalCount);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it.each(
  [true, false].flatMap((initial) =>
    (["accept", "decline", "lobby"] as const).map((action) => ({ initial, action })),
  ),
)("keeps active offers usable after sleep ($initial, $action)", async ({ initial, action }) => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const offer = (status: "offered" | "waiting", serverNow: number) => ({
    rematch: { status, roomId: previous, mode: "east", expiresAt: 160_000 },
    serverNow,
  });
  let resumedAt = 0;
  const send = vi.fn(async (choice: RematchChoice): Promise<Record<string, unknown>> => {
    const serverNow = 155_000 + Math.floor(performance.now() - resumedAt);
    return choice === "decline"
      ? { rematch: { status: "closed" }, serverNow }
      : offer(choice === "accept" ? "waiting" : "offered", serverNow);
  });
  let view: RematchView = initial
    ? readOffer(offer("offered", 100_000), previous)
    : { status: "checking", mode: null, deadline: null };
  const leave = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
    initial ? view : undefined,
  );
  try {
    if (!initial) send.mockResolvedValueOnce(offer("offered", 100_000));
    rematch.begin();
    if (!initial) await vi.advanceTimersByTimeAsync(0);
    resumedAt = performance.now();
    vi.setSystemTime(initial ? 70_000 : 300_000);
    await rematch.respond("status");
    expect(view.status).toBe("offered");
    expect(renderRematch(rematchProps({ view }))).toContain("残り5秒（目安）");
    await vi.advanceTimersByTimeAsync(4999);
    expect(renderRematch(rematchProps({ view }))).toContain("残り1秒（目安）");
    const count = send.mock.calls.length;
    await rematch.respond(action);
    expect(send.mock.calls[count]?.[0]).toBe(action === "lobby" ? "decline" : action);
    if (action === "accept") expect(view.status).toBe("waiting");
    if (action === "decline") expect(view.status).toBe("closed");
    expect(leave).toHaveBeenCalledTimes(action === "lobby" ? 1 : 0);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("stops a pending lobby return at the corrected cutoff when status requests fail", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const send = vi.fn(async (): Promise<Record<string, unknown>> => {
    throw new Error();
  });
  let view = readOffer(
    {
      rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 160_000 },
      serverNow: 100_000,
    },
    previous,
  );
  const leave = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave, unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    send.mockResolvedValueOnce({ rematch: { status: "expired" }, serverNow: 165_000 });
    await rematch.respond("lobby");
    expect(view.returning).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(view.recheck).toBe(true);
    expect(leave).not.toHaveBeenCalled();
    const count = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(count);
    await rematch.respond("lobby");
    expect(leave).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(count);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("allows a late manual start after a server-corrected cutoff", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  const next = "00000000-0000-0000-0000-000000000002";
  const send = vi.fn(async (): Promise<Record<string, unknown>> => ({
    rematch: { status: "expired" },
    serverNow: 170_000,
  }));
  let view = readOffer(
    {
      rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 160_000 },
      serverNow: 100_000,
    },
    previous,
  );
  const start = vi.fn();
  const rematch = createRematch(
    previous,
    { send, show: (value) => (view = value), start, leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await rematch.respond("status");
    expect(view.recheck).toBe(true);
    const room = { seat: "B", mode: "east" };
    send.mockResolvedValueOnce({ rematch: { status: "started", roomId: next }, room });
    await rematch.respond("status");
    expect(start).toHaveBeenCalledWith(next, room, "east");
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("does not extend a known cutoff with a delayed active status", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const previous = "00000000-0000-0000-0000-000000000001";
  let finish!: (reply: Record<string, unknown>) => void;
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => {
    if (Date.now() < 109_000) return { rematch: { status: "expired" }, serverNow: 101_000 };
    if (Date.now() < 110_000) return new Promise((resolve) => (finish = resolve));
    throw new Error();
  });
  let view: RematchView = { status: "waiting", mode: "east", deadline: 101_000 };
  const rematch = createRematch(
    previous,
    { send, show: (next) => (view = next), start: vi.fn(), leave: vi.fn(), unauthorized: vi.fn() },
    view,
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(10_000);
    finish({
      rematch: { status: "waiting", roomId: previous, mode: "east", expiresAt: 161_000 },
      serverNow: 101_000,
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(view.recheck).toBe(true);
    const count = send.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(count);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("ends the session on an unauthorized final status", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const send = vi.fn(async (): Promise<Record<string, unknown>> => {
    if (Date.now() < 111_000) return { rematch: { status: "expired" }, serverNow: 101_000 };
    throw new Response(null, { status: 401 });
  });
  const unauthorized = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    "00000000-0000-0000-0000-000000000001",
    { send, show: vi.fn(), start: vi.fn(), leave: vi.fn(), unauthorized },
    { status: "waiting", mode: "east", deadline: 101_000 },
  );
  try {
    rematch.begin();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(unauthorized).toHaveBeenCalledOnce();
    const count = send.mock.calls.length;
    await rematch.respond("status");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(send).toHaveBeenCalledTimes(count);
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});

it("ends the rematch session on an unauthorized accept", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  const send = vi.fn(async (_choice: RematchChoice): Promise<Record<string, unknown>> => {
    throw new Response(null, { status: 401 });
  });
  const unauthorized = vi.fn(() => rematch.dispose());
  const rematch = createRematch(
    "00000000-0000-0000-0000-000000000001",
    { send, show: vi.fn(), start: vi.fn(), leave: vi.fn(), unauthorized },
    { status: "offered", mode: "east", deadline: 101_000 },
  );
  try {
    rematch.begin();
    await rematch.respond("accept");
    expect(unauthorized).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(70_000);
    await rematch.respond("status");
    expect(send).toHaveBeenCalledOnce();
  } finally {
    rematch.dispose();
    vi.useRealTimers();
  }
});
