import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InputSettings } from "../input-settings";
import type { LobbyProps, RoomView } from "./protocol";

const key = "chinitsu.input-settings";
const defaults: InputSettings = { declaration: "dialog", holdMs: 500, discard: 2, draw: 1 };

function storage(initial?: string) {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set(key, initial);
  return {
    getItem: vi.fn((name: string) => values.get(name) ?? null),
    setItem: vi.fn((name: string, value: string) => void values.set(name, value)),
  };
}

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

function lobbyProps(overrides: Partial<LobbyProps> = {}): LobbyProps {
  return {
    session: { nickname: "自分" },
    room: null,
    invitation: null,
    preview: null,
    connected: true,
    busy: false,
    error: "",
    statistics: { status: "closed" },
    onCommand: vi.fn(),
    onOpenStatistics: vi.fn(),
    onCloseStatistics: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => vi.resetModules());
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("未保存の既定値を読み、返した値の変更で有効な設定を変えない", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  const { loadInputSettings, inputSettingsLoadIssue } = await import("../input-settings");
  const loaded = loadInputSettings();
  expect(loaded).toEqual(defaults);
  loaded.declaration = "immediate";
  expect(loadInputSettings()).toEqual(defaults);
  expect(inputSettingsLoadIssue()).toBeNull();
  expect(saved.getItem).toHaveBeenCalledWith(key);
  expect(saved.setItem).not.toHaveBeenCalled();
});

it("すべての設定の組み合わせを保存し、再読み込み後も復元する", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  for (const declaration of ["dialog", "hold", "double", "immediate"] as const) {
    for (const holdMs of [300, 500, 1000] as const) {
      for (const discard of [1, 2] as const) {
        for (const draw of [1, 2] as const) {
          const expected: InputSettings = { declaration, holdMs, discard, draw };
          const { saveInputSettings } = await import("../input-settings");
          expect(saveInputSettings(expected)).toBe(true);
          expect(JSON.parse(saved.getItem(key)!)).toEqual(expected);
          vi.resetModules();
          const { loadInputSettings } = await import("../input-settings");
          expect(loadInputSettings()).toEqual(expected);
        }
      }
    }
  }
  expect(saved.setItem).toHaveBeenCalledTimes(48);
});

it.each([
  "{",
  "null",
  "[]",
  '"immediate"',
  JSON.stringify({ declaration: "immediate", holdMs: 500, discard: 2 }),
  JSON.stringify({ declaration: "immediate", holdMs: 500, discard: 2, draw: 0 }),
  JSON.stringify({ declaration: "immediate", holdMs: "500", discard: 2, draw: 1 }),
  JSON.stringify({ declaration: "immediate", holdMs: 500, discard: 2, draw: 1, extra: true }),
  JSON.stringify({ declaration: "other", holdMs: 500, discard: 2, draw: 1 }),
])("不正な保存値 %s は全項目を安全な既定値に戻す", async (invalid) => {
  const saved = storage(invalid);
  vi.stubGlobal("localStorage", saved);
  const { loadInputSettings, inputSettingsLoadIssue } = await import("../input-settings");
  expect(loadInputSettings()).toEqual(defaults);
  expect(inputSettingsLoadIssue()).toBe("invalid");
  expect(saved.setItem).not.toHaveBeenCalled();
});

it("壊れた保存値の復帰を操作設定に案内する", async () => {
  vi.stubGlobal("localStorage", storage("{"));
  const { InputSettings } = await import("./InputSettings");
  const { renderToString } = await import("solid-js/web");
  const html = renderToString(() => <InputSettings />);
  expect(html).toContain("保存された操作設定を読み込めないため、既定の設定を使います。");
  expect(html).toMatch(/role="status"/);
  expect(html).toMatch(/value="dialog" selected/);
});

it("保存領域の取得・読み込み失敗は既定値を使い、理由を示す", async () => {
  vi.stubGlobal("localStorage", undefined);
  let settings = await import("../input-settings");
  expect(settings.loadInputSettings()).toEqual(defaults);
  expect(settings.inputSettingsLoadIssue()).toBe("unavailable");

  vi.resetModules();
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("blocked");
    },
  });
  settings = await import("../input-settings");
  expect(settings.loadInputSettings()).toEqual(defaults);
  expect(settings.inputSettingsLoadIssue()).toBe("unavailable");
  const { createInputSettingsEditor } = await import("./InputSettings");
  expect(createInputSettingsEditor().status()).toContain("ブラウザの保存設定を確認");
});

it("保存領域のプロパティ取得自体が失敗しても画面を壊さない", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get: () => {
      throw new Error("blocked");
    },
  });
  try {
    const { loadInputSettings, saveInputSettings, inputSettingsLoadIssue } =
      await import("../input-settings");
    expect(loadInputSettings()).toEqual(defaults);
    expect(inputSettingsLoadIssue()).toBe("unavailable");
    expect(saveInputSettings({ ...defaults, declaration: "immediate" })).toBe(false);
    expect(loadInputSettings()).toEqual(defaults);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

it("未保存の編集と別タブの変更は現在のタブに反映せず、再読み込みでは反映する", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  const settings = await import("../input-settings");
  const { createInputSettingsEditor } = await import("./InputSettings");
  const editor = createInputSettingsEditor();
  editor.edit({ declaration: "immediate", discard: 1 });
  expect(editor.draft().declaration).toBe("immediate");
  expect(settings.loadInputSettings()).toEqual(defaults);
  expect(saved.setItem).not.toHaveBeenCalled();

  const otherTab: InputSettings = { ...defaults, declaration: "immediate" };
  saved.setItem(key, JSON.stringify(otherTab));
  expect(settings.loadInputSettings()).toEqual(defaults);
  vi.resetModules();
  const reloaded = await import("../input-settings");
  expect(reloaded.loadInputSettings()).toEqual(otherTab);
});

it("編集した値は明示保存時だけ有効にし、保存後のオブジェクト変更も影響しない", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  const settings = await import("../input-settings");
  const { createInputSettingsEditor } = await import("./InputSettings");
  const editor = createInputSettingsEditor();
  editor.edit({ declaration: "hold", holdMs: 1000, discard: 1, draw: 2 });
  expect(settings.loadInputSettings()).toEqual(defaults);
  editor.save();
  const expected: InputSettings = { declaration: "hold", holdMs: 1000, discard: 1, draw: 2 };
  expect(settings.loadInputSettings()).toEqual(expected);
  expect(JSON.parse(saved.getItem(key)!)).toEqual(expected);
  expect(editor.status()).toContain("保存しました");
  editor.draft().declaration = "immediate";
  expect(settings.loadInputSettings()).toEqual(expected);
});

it("保存に失敗した場合は元の設定を維持し、失敗と再試行方法を案内する", async () => {
  const saved = storage();
  const write = saved.setItem.getMockImplementation()!;
  saved.setItem.mockImplementation(() => {
    throw new Error("quota");
  });
  vi.stubGlobal("localStorage", saved);
  const settings = await import("../input-settings");
  const { createInputSettingsEditor } = await import("./InputSettings");
  const editor = createInputSettingsEditor();
  editor.edit({ declaration: "immediate" });
  editor.save();
  expect(settings.loadInputSettings()).toEqual(defaults);
  expect(saved.getItem(key)).toBeNull();
  expect(editor.status()).toContain("保存できませんでした");
  expect(editor.status()).toContain("もう一度お試しください");
  expect(editor.status()).toContain("現在の操作方法は変わりません");
  saved.setItem.mockImplementation(write);
  editor.save();
  expect(settings.loadInputSettings().declaration).toBe("immediate");
  expect(JSON.parse(saved.getItem(key)!)).toEqual({ ...defaults, declaration: "immediate" });
  expect(editor.status()).toContain("保存しました");
});

it("入力値が改変されても無効な組み合わせを保存しない", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  const { loadInputSettings, saveInputSettings } = await import("../input-settings");
  expect(loadInputSettings()).toEqual(defaults);
  expect(saveInputSettings({ ...defaults, holdMs: 700 } as unknown as InputSettings)).toBe(false);
  const inherited = Object.assign(Object.create({ declaration: "immediate" }), {
    holdMs: 500,
    discard: 2,
    draw: 1,
    extra: true,
  });
  expect(saveInputSettings(inherited)).toBe(false);
  expect(saved.setItem).not.toHaveBeenCalled();
  expect(loadInputSettings()).toEqual(defaults);
});

it("ロビーの設定に全項目と現在値を表示し、待機室には表示しない", async () => {
  const saved = storage(
    JSON.stringify({ declaration: "double", holdMs: 300, discard: 1, draw: 2 }),
  );
  vi.stubGlobal("localStorage", saved);
  const { Lobby } = await import("./Lobby");
  const { renderToString } = await import("solid-js/web");
  const props = lobbyProps();
  const html = renderToString(() => <Lobby {...props} />);
  for (const text of [
    "操作設定",
    "宣言の確定方法",
    "長押し時間",
    "通常打牌",
    "摸牌",
    "操作設定を保存",
  ]) {
    expect(html).toContain(text);
  }
  for (const [id, value] of [
    ["input-declaration", "double"],
    ["input-hold-ms", "300"],
    ["input-discard", "1"],
    ["input-draw", "2"],
  ]) {
    const select = html.match(new RegExp(`<select id="${id}"[^>]*>(.*?)</select>`));
    expect(select?.[1]).toContain(`value="${value}" selected`);
  }
  expect(html).toContain("アカウントの削除後も残ります");
  expect(renderToString(() => <Lobby {...lobbyProps({ room })} />)).not.toContain("操作設定を保存");
  expect(renderToString(() => <Lobby {...lobbyProps({ session: null })} />)).not.toContain(
    "操作設定を保存",
  );
});

it("ロビーを経ずに対局へ復帰する場合も、アプリ起動後の別タブの変更を反映しない", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  vi.stubGlobal("window", {});
  const settings = await import("../input-settings");
  saved.setItem(key, JSON.stringify({ ...defaults, declaration: "immediate" }));
  expect(settings.loadInputSettings()).toEqual(defaults);
});

it("待機室を開いた時点で設定を固定し、その後の別タブの即時設定を反映しない", async () => {
  const saved = storage();
  vi.stubGlobal("localStorage", saved);
  vi.stubGlobal("window", {});
  const { Lobby } = await import("./Lobby");
  const { renderToString } = await import("solid-js/web");
  const settings = await import("../input-settings");
  renderToString(() => <Lobby {...lobbyProps({ room })} />);
  saved.setItem(key, JSON.stringify({ ...defaults, declaration: "immediate" }));
  expect(settings.loadInputSettings()).toEqual(defaults);
});

it("設定の表示・編集・保存は通信やロビーのコマンドを発生させない", async () => {
  const saved = storage();
  const fetch = vi.fn();
  const webSocket = vi.fn();
  vi.stubGlobal("localStorage", saved);
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("WebSocket", webSocket);
  const { Lobby } = await import("./Lobby");
  const { createInputSettingsEditor } = await import("./InputSettings");
  const { renderToString } = await import("solid-js/web");
  const props = lobbyProps();
  renderToString(() => <Lobby {...props} />);
  const editor = createInputSettingsEditor();
  editor.edit({ declaration: "double", draw: 2 });
  editor.save();
  expect(fetch).not.toHaveBeenCalled();
  expect(webSocket).not.toHaveBeenCalled();
  expect(props.onCommand).not.toHaveBeenCalled();
  expect(props.onOpenStatistics).not.toHaveBeenCalled();
});
