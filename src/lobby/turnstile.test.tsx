import { afterEach, expect, it, vi } from "vitest";
import { verifyGuest } from "./turnstile";

type Options = {
  sitekey: string;
  action: string;
  appearance: string;
  size: string;
  retry: string;
  "response-field": boolean;
  callback: (token: string) => void;
  "error-callback": () => void;
  "expired-callback": () => void;
  "timeout-callback": () => void;
  "unsupported-callback": () => void;
};

function browser() {
  const script = Object.assign(new EventTarget(), {
    src: "",
    async: false,
    remove: vi.fn(),
  });
  const append = vi.fn();
  const window: { turnstile?: unknown } = {};
  const frame = Object.assign(new EventTarget(), {
    src: "",
    contentWindow: window,
    contentDocument: { createElement: vi.fn(() => script), head: { append }, body: {} },
    remove: vi.fn(),
  });
  const mount = vi.fn(() => frame.dispatchEvent(new Event("load")));
  vi.stubGlobal("document", { createElement: vi.fn(() => frame) });
  vi.stubGlobal("window", {});
  const container = { append: mount } as unknown as HTMLElement;
  let options!: Options;
  const api = {
    ready: vi.fn(() => {
      throw Error("ready is unavailable for an async script");
    }),
    render: vi.fn((_container: HTMLElement, value: Options) => {
      options = value;
      return "widget-id";
    }),
    remove: vi.fn(),
  };
  return {
    script,
    frame,
    append,
    container,
    api,
    load() {
      window.turnstile = api;
      script.dispatchEvent(new Event("load"));
    },
    get options() {
      return options;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("要求時だけ公式スクリプトを読み、対話が必要な場合だけ表示して1回のトークンを返す", async () => {
  const page = browser();
  const abort = new AbortController();
  const pending = verifyGuest("public-sitekey", page.container, abort.signal);
  expect(page.frame.src).toBe("/guest-check.html");
  expect(page.script.src).toBe(
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
  );
  expect(page.append).toHaveBeenCalledOnce();
  page.load();
  expect(page.api.ready).not.toHaveBeenCalled();
  expect(page.api.render).toHaveBeenCalledOnce();
  expect(page.options).toMatchObject({
    sitekey: "public-sitekey",
    action: "guest",
    appearance: "interaction-only",
    size: "compact",
    retry: "never",
    "response-field": false,
  });
  page.options.callback("synthetic-token");
  page.options.callback("duplicate-synthetic-token");
  await expect(pending).resolves.toBe("synthetic-token");
  expect(page.api.remove).toHaveBeenCalledOnce();
  expect(page.api.remove).toHaveBeenCalledWith("widget-id");
  expect(page.frame.remove).toHaveBeenCalledOnce();
  expect(page.script.remove).toHaveBeenCalledOnce();
});

it.each([
  "error-callback",
  "expired-callback",
  "timeout-callback",
  "unsupported-callback",
] as const)(
  "%s 後は古い成功通知を無視し、次回は新たなウィジェットで再認証する",
  async (failure) => {
    const page = browser();
    const abort = new AbortController();
    const first = verifyGuest("public-sitekey", page.container, abort.signal);
    page.load();
    const old = page.options;
    old[failure]();
    old.callback("old-synthetic-token");
    await expect(first).rejects.toThrow();
    expect(page.frame.remove).toHaveBeenCalledOnce();
    const fresh = browser();
    const next = verifyGuest("public-sitekey", fresh.container, abort.signal);
    fresh.load();
    expect(fresh.api.render).toHaveBeenCalledOnce();
    fresh.options.callback("new-synthetic-token");
    await expect(next).resolves.toBe("new-synthetic-token");
    expect(fresh.api.remove).toHaveBeenCalledOnce();
  },
);

it("読み込みの失敗・中断時にスクリプトを片付け、遅れて届く通知では描画しない", async () => {
  const page = browser();
  const abort = new AbortController();
  const pending = verifyGuest("public-sitekey", page.container, abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow();
  page.load();
  expect(page.api.render).not.toHaveBeenCalled();
  expect(page.script.remove).toHaveBeenCalledOnce();
});

it("スクリプトの取得に失敗すると、遅れて届く通知を無視する", async () => {
  const page = browser();
  const pending = verifyGuest("public-sitekey", page.container, new AbortController().signal);
  page.script.dispatchEvent(new Event("error"));
  await expect(pending).rejects.toThrow();
  page.load();
  expect(page.api.render).not.toHaveBeenCalled();
  expect(page.script.remove).toHaveBeenCalledOnce();
});

it("描画後の中止はウィジェットを破棄し、遅れて届くトークンを使わない", async () => {
  const page = browser();
  const abort = new AbortController();
  const pending = verifyGuest("public-sitekey", page.container, abort.signal);
  page.load();
  abort.abort();
  page.options.callback("late-synthetic-token");
  await expect(pending).rejects.toThrow();
  expect(page.api.remove).toHaveBeenCalledOnce();
});

it.each(["", "x".repeat(2049), "invalid\nheader"])(
  "無効なトークンは送信せず失敗にする",
  async (token) => {
    const page = browser();
    const pending = verifyGuest("public-sitekey", page.container, new AbortController().signal);
    page.load();
    page.options.callback(token);
    await expect(pending).rejects.toThrow();
    expect(page.api.remove).toHaveBeenCalledOnce();
  },
);

it("スクリプトが届かない場合は待ち続けず再試行できる", async () => {
  vi.useFakeTimers();
  const page = browser();
  const pending = verifyGuest("public-sitekey", page.container, new AbortController().signal);
  const rejection = expect(pending).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(20_000);
  await rejection;
  expect(page.script.remove).toHaveBeenCalledOnce();
});
