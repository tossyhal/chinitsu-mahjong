import { renderToString } from "solid-js/web";
import { afterEach, expect, it, vi } from "vitest";
import { Lobby, RenameForm, invitationUrl } from "./Lobby";
import {
  initialInteraction,
  previewKey,
  roomKey,
  transition,
  validNickname,
  type LobbyContext,
} from "./interaction";
import type { LobbyProps, RoomView } from "./protocol";

afterEach(() => vi.unstubAllGlobals());

const session = { nickname: "自分" };
const preview = {
  roomId: "room-1",
  nickname: "部屋主",
  expiresAt: 1_700_000_000_000,
  mode: "deathmatch" as const,
};

function room(seat: "A" | "B" = "A"): RoomView {
  return {
    roomId: "room-1",
    mode: "deathmatch",
    status: "waiting",
    expiresAt: 1_700_000_000_000,
    revision: 1,
    seat,
    names: { A: "部屋主", B: "参加者" },
    ready: { A: false, B: false },
  };
}

function context(overrides: Partial<LobbyContext> = {}): LobbyContext {
  return {
    session,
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
    statistics: { status: "closed" },
    onCommand: () => {},
    onOpenStatistics: () => {},
    onCloseStatistics: () => {},
    ...overrides,
  };
  return renderToString(() => <Lobby {...props} />).replace(/<!--.*?-->/g, "");
}

it("ゲスト登録の連打は親へ一度だけ渡す", () => {
  const ctx = context({ session: null });
  const event = { type: "request", command: { type: "guest", nickname: "たろう" } } as const;
  const first = transition(initialInteraction, event, ctx);
  expect(first.effect).toEqual(event.command);
  expect(transition(first.state, event, ctx).effect).toBeUndefined();
});

it("名前は見た目の文字数で検証し、空白・制御文字・13文字を拒否する", () => {
  for (const name of ["", "　 ", "a\n", "a\u202e", "あ".repeat(13), "\u0301"]) {
    expect(validNickname(name)).toBe(false);
  }
  expect(validNickname("👨‍👩‍👧‍👦".repeat(12))).toBe(true);
  expect(validNickname("か\u3099")).toBe(true);
  for (const unit of ["a", "か\u3099", "👨‍👩‍👧‍👦"]) {
    for (let count = 1; count <= 12; count++) expect(validNickname(unit.repeat(count))).toBe(true);
  }
});

it("stops segmenting after the thirteenth grapheme", () => {
  const iterator = new Intl.Segmenter("ja", { granularity: "grapheme" })
    .segment("x")
    [Symbol.iterator]();
  const prototype = Object.getPrototypeOf(iterator) as typeof iterator;
  const next = prototype.next;
  let yielded = 0;
  const spy = vi.spyOn(prototype, "next").mockImplementation(function (this: typeof iterator) {
    const result = next.call(this);
    if (!result.done) yielded++;
    return result;
  });
  try {
    for (const unit of ["a", "か\u3099", "👨‍👩‍👧‍👦"]) {
      for (const length of [1, 12, 13, 512]) {
        yielded = 0;
        expect(validNickname(unit.repeat(length))).toBe(length <= 12);
        expect(yielded).toBe(Math.min(length, 13));
      }
    }
  } finally {
    spy.mockRestore();
  }
});

it("enforces the 12-grapheme boundary for guest registration and rename", () => {
  for (const unit of ["a", "か\u3099", "ש\u05bc\u05c1", "👨‍👩‍👧‍👦"]) {
    for (const count of [12, 13]) {
      const nickname = unit.repeat(count);
      const guest = { type: "guest", nickname } as const;
      expect(
        transition(
          initialInteraction,
          { type: "request", command: guest },
          context({ session: null }),
        ).effect,
      ).toEqual(count === 12 ? guest : undefined);
      const ctx = context();
      const opened = transition(initialInteraction, { type: "openRename" }, ctx).state;
      const edited = transition(opened, { type: "editRename", nickname }, ctx).state;
      const rename = { type: "rename", nickname } as const;
      const result = transition(edited, { type: "request", command: rename }, ctx);
      expect(result.effect).toEqual(count === 12 ? rename : undefined);
      if (count === 13) expect(result.state.rename?.invalid).toBe(true);
    }
  }
});

it("starts and validates nicknames without Intl.Segmenter", async () => {
  vi.stubGlobal("Intl", Object.create(Intl, { Segmenter: { value: undefined } }));
  vi.resetModules();
  const { Lobby: CompatibleLobby } = await import("./Lobby");
  const {
    initialInteraction: initial,
    transition: move,
    validNickname: valid,
  } = await import("./interaction");
  const props: LobbyProps = {
    ...context(),
    invitation: null,
    connected: true,
    onCommand: () => {},
    onOpenStatistics: () => {},
    onCloseStatistics: () => {},
  };
  expect(renderToString(() => <CompatibleLobby {...props} session={null} />)).toContain(
    "ゲストで始める",
  );
  expect(renderToString(() => <CompatibleLobby {...props} />)).toContain("部屋を作る");

  const validNames = [
    "a".repeat(12),
    "a".repeat(11) + "a\u0301",
    "か\u3099".repeat(12),
    "ש\u05bc\u05c1".repeat(12),
    "👨‍👩‍👧‍👦".repeat(12),
    "か\u3099".repeat(13),
    "👨‍👩‍👧‍👦".repeat(13),
    "a".repeat(13) + "か",
  ];
  const invalidNames = ["", "　 ", "\u0301", "\u200d", "a\n", "a\u202e", "\ud800", "a".repeat(13)];
  for (const [names, accepted] of [
    [validNames, true],
    [invalidNames, false],
  ] as const) {
    for (const nickname of names) {
      expect(valid(nickname)).toBe(accepted);
      const guest = { type: "guest", nickname } as const;
      expect(
        move(initial, { type: "request", command: guest }, context({ session: null })).effect,
      ).toEqual(accepted ? guest : undefined);
      const ctx = context();
      const opened = move(initial, { type: "openRename" }, ctx).state;
      const edited = move(opened, { type: "editRename", nickname }, ctx).state;
      const rename = { type: "rename", nickname } as const;
      const result = move(edited, { type: "request", command: rename }, ctx);
      expect(result.effect).toEqual(accepted ? rename : undefined);
      if (!accepted) expect(result.state.rename?.invalid).toBe(true);
    }
  }
});

it("名前変更フォームは入力値をテキストで示し、検証エラーと送信中を表す", () => {
  const view = (invalid: boolean, disabled: boolean) =>
    renderToString(() => (
      <RenameForm
        nickname={'"><script>'}
        invalid={invalid}
        disabled={disabled}
        onEdit={() => {}}
        onSave={() => {}}
        onCancel={() => {}}
      />
    ));
  const normal = view(false, false);
  expect(normal).toContain('for="lobby-rename"');
  expect(normal).toContain('value="&quot;><script>"');
  expect(normal).not.toContain('"><script>');
  expect(normal).toContain('aria-invalid="false"');
  expect(normal).toContain('type="submit"');
  expect(normal).toContain("取消");
  const invalid = view(true, false);
  expect(invalid).toContain('aria-invalid="true"');
  expect(invalid).toContain("表示できる文字を1〜12文字で入力してください。");
  const busy = view(false, true);
  expect(busy).toContain('aria-describedby="lobby-rename-hint lobby-rename-error" disabled>');
  expect(busy).toMatch(/<button[^>]*disabled[^>]*>取消<\/button>/);
  expect(busy).toMatch(/<button[^>]*disabled[^>]*>保存<\/button>/);
});

it("名前の編集を現在名から始め、取消と未変更の保存では送信しない", () => {
  const ctx = context();
  const opened = transition(initialInteraction, { type: "openRename" }, ctx);
  expect(opened.state.rename?.nickname).toBe(session.nickname);
  expect(opened.effect).toBeUndefined();
  const edited = transition(opened.state, { type: "editRename", nickname: "下書き" }, ctx).state;
  expect(edited.rename?.key).toBe(opened.state.rename?.key);
  const canceled = transition(edited, { type: "cancel" }, ctx).state;
  expect(canceled.rename).toBeNull();
  const reopened = transition(canceled, { type: "openRename" }, ctx).state;
  expect(reopened.rename?.nickname).toBe(session.nickname);
  expect(reopened.rename?.key).not.toBe(opened.state.rename?.key);
  const unchanged = transition(
    opened.state,
    { type: "request", command: { type: "rename", nickname: session.nickname } },
    ctx,
  );
  expect(unchanged.effect).toBeUndefined();
  expect(unchanged.state.rename).toBeNull();
});

it("名前変更は登録と同じ検証を行い、処理中は他の操作も重複送信もしない", () => {
  const ctx = context();
  const opened = transition(initialInteraction, { type: "openRename" }, ctx).state;
  for (const nickname of ["", "　", "a\n", "a\u202e", "あ".repeat(13), "\u0301"]) {
    const edited = transition(opened, { type: "editRename", nickname }, ctx).state;
    const result = transition(
      edited,
      { type: "request", command: { type: "rename", nickname } },
      ctx,
    );
    expect(result.effect).toBeUndefined();
    expect(result.state.rename?.invalid).toBe(true);
    const corrected = transition(result.state, { type: "editRename", nickname: "新しい名前" }, ctx);
    expect(corrected.state.rename?.invalid).toBe(false);
  }
  const nickname = "👨‍👩‍👧‍👦".repeat(12);
  const edited = transition(opened, { type: "editRename", nickname }, ctx).state;
  const command = { type: "rename", nickname } as const;
  expect(
    transition(edited, { type: "request", command: { type: "rename", nickname: "古い入力" } }, ctx)
      .effect,
  ).toBeUndefined();
  expect(
    transition(edited, { type: "request", command: { type: "create" } }, ctx).effect,
  ).toBeUndefined();
  expect(
    transition(edited, { type: "request", command: { type: "preview", code: "123456" } }, ctx)
      .effect,
  ).toBeUndefined();
  const sent = transition(edited, { type: "request", command }, ctx);
  expect(sent.effect).toEqual(command);
  expect(transition(sent.state, { type: "request", command }, ctx).effect).toBeUndefined();
  expect(transition(sent.state, { type: "cancel" }, ctx).state.rename).not.toBeNull();
  expect(
    transition(sent.state, { type: "request", command: { type: "create" } }, ctx).effect,
  ).toBeUndefined();
});

it("名前変更はbusy解除だけで成功にせず、失敗時は入力を保って再試行できる", () => {
  const ctx = context();
  const opened = transition(initialInteraction, { type: "openRename" }, ctx).state;
  const edited = transition(opened, { type: "editRename", nickname: "新しい名前" }, ctx).state;
  const command = { type: "rename", nickname: "新しい名前" } as const;
  const sent = transition(edited, { type: "request", command }, ctx);
  const inFlight = transition(sent.state, { type: "sync" }, { ...ctx, busy: true }).state;
  const failed = transition(inFlight, { type: "sync" }, { ...ctx, error: "通信失敗" }).state;
  expect(failed.rename?.nickname).toBe("新しい名前");
  const uncertain = { ...ctx, error: "通信失敗" };
  const original = { type: "rename", nickname: session.nickname } as const;
  const restored = transition(
    failed,
    { type: "editRename", nickname: original.nickname },
    uncertain,
  );
  expect(
    transition(restored.state, { type: "request", command: original }, uncertain).effect,
  ).toEqual(original);
  expect(
    transition(failed, { type: "request", command }, { ...ctx, error: "通信失敗" }).effect,
  ).toEqual(command);
  const caught = transition(sent.state, { type: "failed" }, ctx).state;
  expect(transition(caught, { type: "request", command }, ctx).effect).toEqual(command);
  const retry = transition(failed, { type: "request", command }, ctx).state;
  const stillWaiting = transition(retry, { type: "sync" }, ctx).state;
  expect(stillWaiting.rename).not.toBeNull();
  expect(transition(stillWaiting, { type: "request", command }, ctx).effect).toBeUndefined();
  const reflected = context({ session: { nickname: "新しい名前" } });
  const succeeded = transition(stillWaiting, { type: "sync" }, reflected).state;
  expect(succeeded.rename).toBeNull();
  expect(succeeded.pending).toBeNull();
  const reflectedWhileBusy = { ...reflected, busy: true };
  const acknowledged = transition(inFlight, { type: "sync" }, reflectedWhileBusy).state;
  expect(acknowledged.rename).toBeNull();
  expect(acknowledged.pending).not.toBeNull();
  expect(transition(acknowledged, { type: "sync" }, reflected).state.pending).toBeNull();
});

it("名前変更中に本人・席・プレビュー・戦績が変われば古い編集と送信を破棄する", () => {
  const ctx = context();
  for (const unavailable of [
    context({ session: null }),
    context({ room: room() }),
    context({ preview }),
    context({ statistics: { status: "loading" } }),
    context({ busy: true }),
  ]) {
    expect(
      transition(initialInteraction, { type: "openRename" }, unavailable).state.rename,
    ).toBeNull();
  }
  const opened = transition(initialInteraction, { type: "openRename" }, ctx).state;
  const edited = transition(opened, { type: "editRename", nickname: "変更先" }, ctx).state;
  const command = { type: "rename", nickname: "変更先" } as const;
  for (const changed of [
    context({ session: null }),
    context({ session: { nickname: session.nickname } }),
    context({ session: { nickname: "別の本人" } }),
    context({ room: room() }),
    context({ preview }),
    context({ statistics: { status: "loading" } }),
  ]) {
    expect(transition(edited, { type: "sync" }, changed).state.rename).toBeNull();
    expect(transition(edited, { type: "request", command }, changed).effect).toBeUndefined();
    expect(
      transition(edited, { type: "request", command: { type: "create" } }, changed).effect,
    ).toBeUndefined();
  }
  const sent = transition(edited, { type: "request", command }, ctx).state;
  const switched = transition(sent, { type: "sync" }, context({ session: { ...session } })).state;
  expect(switched.rename).toBeNull();
  expect(switched.pending).toBeNull();
  const inFlight = transition(sent, { type: "sync" }, { ...ctx, busy: true }).state;
  const newSession = context({ session: { ...session }, busy: true });
  const switchedInFlight = transition(inFlight, { type: "sync" }, newSession).state;
  expect(switchedInFlight.rename).toBeNull();
  expect(switchedInFlight.pending).not.toBeNull();
  expect(
    transition(switchedInFlight, { type: "request", command: { type: "create" } }, newSession)
      .effect,
  ).toBeUndefined();
  expect(
    transition(switchedInFlight, { type: "sync" }, { ...newSession, busy: false }).state.pending,
  ).toBeNull();
});

it("コード照合では入室せず、表示したプレビューへの明示参加だけを送る", () => {
  const idle = context();
  const bad = transition(
    initialInteraction,
    { type: "request", command: { type: "preview", code: "12345" } },
    idle,
  );
  expect(bad.effect).toBeUndefined();
  const lookup = transition(
    initialInteraction,
    { type: "request", command: { type: "preview", code: "001234" } },
    idle,
  );
  expect(lookup.effect).toEqual({ type: "preview", code: "001234" });
  expect(
    transition(initialInteraction, { type: "request", command: { type: "join" } }, idle).effect,
  ).toBeUndefined();
  const showing = context({ preview });
  const settled = transition(lookup.state, { type: "sync" }, showing).state;
  expect(
    transition(settled, { type: "request", command: { type: "join" }, key: "old" }, showing).effect,
  ).toBeUndefined();
  const join = transition(
    settled,
    { type: "request", command: { type: "join" }, key: previewKey(preview) },
    showing,
  );
  expect(join.effect).toEqual({ type: "join" });
  expect(
    transition(
      join.state,
      { type: "request", command: { type: "join" }, key: previewKey(preview) },
      showing,
    ).effect,
  ).toBeUndefined();
  expect(
    transition(
      initialInteraction,
      { type: "request", command: { type: "cancelPreview" }, key: previewKey(preview) },
      showing,
    ).effect,
  ).toEqual({ type: "cancelPreview" });
});

it("失敗・busy解除後には再試行でき、処理中はほかの要求も遮断する", () => {
  const idle = context();
  const create = { type: "request", command: { type: "create" } } as const;
  const first = transition(initialInteraction, create, idle);
  expect(first.effect).toEqual({ type: "create" });
  expect(
    transition(first.state, { type: "request", command: { type: "preview", code: "123456" } }, idle)
      .effect,
  ).toBeUndefined();
  const inFlight = transition(first.state, { type: "sync" }, { ...idle, busy: true }).state;
  const failed = transition(inFlight, { type: "sync" }, { ...idle, error: "通信失敗" }).state;
  expect(transition(failed, create, { ...idle, error: "通信失敗" }).effect).toEqual({
    type: "create",
  });
  const caught = transition(first.state, { type: "failed" }, idle).state;
  expect(transition(caught, create, idle).effect).toEqual({ type: "create" });
  const previousError = context({ error: "前のエラー" });
  const retried = transition(initialInteraction, create, previousError).state;
  const errorCleared = transition(retried, { type: "sync" }, idle).state;
  expect(transition(errorCleared, create, idle).effect).toBeUndefined();
});

it("準備・削除・退出は確認が必要で、取消と部屋更新後の古い確認は送られない", () => {
  for (const seat of ["A", "B"] as const) {
    const current = room(seat);
    const ctx = context({ room: current });
    const key = roomKey(current);
    for (const type of ["ready", "leave"] as const) {
      const proposed = transition(
        initialInteraction,
        { type: "request", command: { type }, key },
        ctx,
      );
      expect(proposed.effect).toBeUndefined();
      expect(proposed.state.confirmation?.type).toBe(type);
      const canceled = transition(proposed.state, { type: "cancel" }, ctx);
      expect(transition(canceled.state, { type: "confirm", key }, ctx).effect).toBeUndefined();
      expect(transition(proposed.state, { type: "confirm", key }, ctx).effect).toEqual({ type });
      const changed = context({
        room: { ...current, revision: 2, names: { ...current.names, B: "別の人" } },
      });
      expect(transition(proposed.state, { type: "confirm", key }, changed).effect).toBeUndefined();
    }
  }
});

it("空席・自分の準備完了後は準備できず、開始済みは更新だけを受け付ける", () => {
  for (const current of [
    { ...room(), names: { A: "部屋主", B: null } },
    { ...room(), ready: { A: true, B: false } },
  ]) {
    const ctx = context({ room: current });
    const ready = transition(
      initialInteraction,
      { type: "request", command: { type: "ready" }, key: roomKey(current) },
      ctx,
    );
    expect(ready.state.confirmation).toBeNull();
  }
  const started = { ...room(), status: "starting" } as const;
  const ctx = context({ room: started });
  for (const type of ["ready", "leave"] as const) {
    expect(
      transition(
        initialInteraction,
        { type: "request", command: { type }, key: roomKey(started) },
        ctx,
      ).state.confirmation,
    ).toBeNull();
  }
  expect(
    transition(
      initialInteraction,
      { type: "request", command: { type: "refresh" }, key: roomKey(started) },
      ctx,
    ).effect,
  ).toEqual({ type: "refresh" });
});

it("作成時は3形式から選べ、確認と待機には予約された形式と固定条件を示す", () => {
  const start = render();
  expect(start).toContain('for="lobby-mode"');
  for (const mode of ["deathmatch", "east", "half"]) expect(start).toContain(`value="${mode}"`);
  expect(start).toMatch(/value="deathmatch"[^>]*selected/);
  for (const [mode, label] of [
    ["deathmatch", "デスマッチ"],
    ["east", "東風戦"],
    ["half", "半荘戦"],
  ] as const) {
    for (const html of [
      render({ preview: { ...preview, mode } }),
      render({ room: { ...room(), mode } }),
    ]) {
      expect(html).toContain(label);
      expect(html).toContain("100,000点");
      expect(html).toContain("鳴きあり");
      expect(html).toContain("20秒＋局内40秒");
    }
    const create = { type: "request", command: { type: "create", mode } } as const;
    expect(transition(initialInteraction, create, context()).effect).toEqual(create.command);
  }
  expect(previewKey(preview)).not.toBe(previewKey({ ...preview, mode: "half" }));
  expect(roomKey(room())).not.toBe(roomKey({ ...room(), mode: "east" }));
});

it("戦績画面は引き分けを含む勝率と記録済み対戦だけの平均を示す", () => {
  const empty = {
    wins: 0,
    losses: 0,
    draws: 0,
    bestStreak: 0,
    netPoints: 0,
    busts: 0,
    knockouts: 0,
    scoredGames: 0,
  };
  const data = {
    overall: {
      ...empty,
      wins: 1,
      losses: 1,
      draws: 1,
      bestStreak: 1,
      netPoints: 10000,
      scoredGames: 2,
    },
    deathmatch: { ...empty, wins: 1, draws: 1, bestStreak: 1, netPoints: 10000, scoredGames: 2 },
    east: empty,
    half: empty,
  };
  const html = render({ statistics: { status: "ready", data } });
  for (const text of [
    "自分の戦績",
    "33.33%",
    "5,000点",
    "記録のある対戦のみ",
    "データなし",
    "デスマッチ",
    "東風戦",
    "半荘戦",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("部屋を作る");
});

it("未対戦、読込中、取得失敗と再試行を区別する", () => {
  const loading = render({ statistics: { status: "loading" } });
  expect(loading).toContain("戦績を読み込んでいます");
  expect(loading).toContain("閉じる");
  const error = render({ statistics: { status: "error", message: "取得できません" } });
  expect(error).toContain("取得できません");
  expect(error).toContain("再試行");
  const empty = {
    wins: 0,
    losses: 0,
    draws: 0,
    bestStreak: 0,
    netPoints: 0,
    busts: 0,
    knockouts: 0,
    scoredGames: 0,
  };
  const html = render({
    statistics: {
      status: "ready",
      data: { overall: empty, deathmatch: empty, east: empty, half: empty },
    },
  });
  expect(html).toContain("未対戦");
  expect(html).toContain("データなし");
  expect(html).not.toContain("NaN");
  expect(html).not.toContain("Infinity");
});

it("記録済みの零収支と未記録を区別し、負の平均収支を計算する", () => {
  const empty = {
    wins: 0,
    losses: 0,
    draws: 0,
    bestStreak: 0,
    netPoints: 0,
    busts: 0,
    knockouts: 0,
    scoredGames: 0,
  };
  const legacy = { ...empty, wins: 1, bestStreak: 1 };
  const noScores = render({
    statistics: {
      status: "ready",
      data: { overall: legacy, deathmatch: empty, east: empty, half: empty },
    },
  });
  expect(noScores).toContain("記録のある対戦のみ");
  expect(noScores).toMatch(/平均得点収支<\/dt><dd>データなし<\/dd>/);
  expect(noScores).toMatch(/飛び<\/dt><dd>データなし<\/dd>/);
  const recorded = {
    ...empty,
    wins: 1,
    losses: 1,
    draws: 2,
    bestStreak: 1,
    scoredGames: 4,
    netPoints: -1,
  };
  const complete = render({
    statistics: {
      status: "ready",
      data: { overall: recorded, deathmatch: recorded, east: empty, half: empty },
    },
  });
  expect(complete).toContain("25%");
  expect(complete).toContain("-0.25点");
  expect(complete).not.toContain("記録のある対戦のみ");
  const zero = { ...recorded, netPoints: 0 };
  expect(
    render({
      statistics: {
        status: "ready",
        data: { overall: zero, deathmatch: zero, east: empty, half: empty },
      },
    }),
  ).toMatch(/平均得点収支<\/dt><dd>0点<\/dd>/);
});

it("名前変更の入口は本人の着席前ロビーの設定だけに出す", () => {
  expect(render()).toContain("設定");
  expect(render()).toContain("名前を変更");
  for (const overrides of [
    { session: null },
    { preview },
    { room: room() },
    { statistics: { status: "loading" } as const },
  ]) {
    expect(render(overrides)).not.toContain("名前を変更");
  }
});

it("戦績の入口は本人のロビーだけに出す", () => {
  expect(render()).toContain("自分の戦績を見る");
  expect(render({ session: null })).not.toContain("自分の戦績を見る");
  expect(render({ preview })).not.toContain("自分の戦績を見る");
  expect(render({ room: room() })).not.toContain("自分の戦績を見る");
});

it("画面はゲスト、コード照合、参加確認、進行中を区別し、条件と状態を表示する", () => {
  const guest = render({ session: null });
  expect(guest).toContain("ゲストで始める");
  expect(guest).toContain('for="lobby-nickname"');
  const start = render();
  expect(start).toContain("部屋を作る");
  expect(start).toContain("部屋を確認");
  expect(start).not.toContain("参加する");
  const confirmation = render({ preview });
  for (const text of ["部屋主", "デスマッチ", "100,000点", "20秒＋局内40秒", "参加する", "戻る"])
    expect(confirmation).toContain(text);
  const started = render({ room: { ...room(), status: "starting" } });
  expect(started).toContain("更新して対局に戻る");
  expect(started).not.toContain("部屋を削除");
  expect(started).not.toContain("準備する");
  expect(render({ room: { ...room(), status: "deleted" } })).toContain("この部屋は削除されました");
  expect(render({ room: { ...room(), status: "expired" } })).toContain("この部屋は期限切れです");
  expect(render({ room: room("B") })).toContain("部屋から退出");
});

it("接続の確認前は準備と退出を禁止し、状況の更新は許可する", () => {
  const html = render({ room: room("B"), connected: false });
  expect(html).toMatch(/<button[^>]*disabled[^>]*>準備する<\/button>/);
  expect(html).toMatch(/<button[^>]*disabled[^>]*>部屋から退出<\/button>/);
  expect(html).toMatch(/<button type="button">状況を更新<\/button>/);
});

it("部屋主の復帰時はコードと注意を残し、URL欄とコピー操作を出さない", () => {
  vi.stubGlobal("location", { origin: "https://game.example" });
  const html = render({ room: room(), invitation: { code: "001234" } });
  expect(html).toContain("001234");
  expect(html).toContain("本人確認はできません");
  expect(html).not.toContain("lobby-url");
  expect(html).not.toContain("#invite=");
  expect(html).not.toContain("URLをコピー");
});

it("招待は部屋主だけに表示し、名前はテキストとして扱い、通信中・失敗を示す", () => {
  vi.stubGlobal("location", { origin: "https://game.example" });
  const invitation = { token: "a_b-c", code: "001234" };
  expect(invitationUrl("https://game.example", invitation.token)).toBe(
    "https://game.example/#invite=a_b-c",
  );
  const host = render({ room: { ...room(), names: { A: "<script>", B: "参加者" } }, invitation });
  expect(host).toContain("https://game.example/#invite=a_b-c");
  expect(host).toContain("001234");
  expect(host).toContain("&lt;script>");
  expect(host).not.toContain("<script>");
  expect(render({ room: room("B"), invitation })).not.toContain("001234");
  const busy = render({ room: room(), busy: true, error: "更新できません" });
  expect(busy).toContain('role="status"');
  expect(busy).toContain('role="alert"');
  expect(busy).toContain("更新できません");
  expect(busy).toMatch(/<button[^>]*disabled/);
});
