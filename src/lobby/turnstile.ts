type Turnstile = {
  ready(callback: () => void): void;
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action: "guest";
      appearance: "interaction-only";
      size: "compact";
      language: "ja";
      retry: "never";
      "refresh-expired": "never";
      "refresh-timeout": "never";
      "response-field": false;
      "before-interactive-callback"(): void;
      callback(token: string): void;
      "error-callback"(): boolean;
      "expired-callback"(): void;
      "timeout-callback"(): void;
      "unsupported-callback"(): void;
    },
  ): string;
  remove(widget: string): void;
};

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

export function verifyGuest(
  sitekey: string,
  container: HTMLElement,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let finished = false;
    let script: HTMLScriptElement | undefined;
    let api: Turnstile | undefined;
    let widget: string | undefined;
    // 対局へ進む前に、外部スクリプトの実行環境ごと破棄する。
    const frame = document.createElement("iframe");
    let timer = setTimeout(() => finish(), 15_000);

    function removeWidget() {
      if (api && widget !== undefined) {
        const id = widget;
        widget = undefined;
        try {
          api.remove(id);
        } catch {
          // 先にウィジェットが破棄されていても処理を終える。
        }
      }
    }

    function finish(token?: string) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      script?.removeEventListener("load", loaded);
      script?.removeEventListener("error", fail);
      script?.remove();
      removeWidget();
      frame.removeEventListener("load", loadScript);
      frame.removeEventListener("error", fail);
      frame.remove();
      if (token && !token.includes(",") && /^[\x21-\x7e]{1,2048}$/.test(token)) resolve(token);
      else reject(new Error("guest verification failed"));
    }

    function fail() {
      finish();
    }

    function render(current: Turnstile, target: HTMLElement) {
      api = current;
      try {
        current.ready(() => {
          if (finished) return;
          clearTimeout(timer);
          timer = setTimeout(fail, 120_000);
          try {
            widget = current.render(target, {
              sitekey,
              action: "guest",
              appearance: "interaction-only",
              size: "compact",
              language: "ja",
              retry: "never",
              "refresh-expired": "never",
              "refresh-timeout": "never",
              "response-field": false,
              "before-interactive-callback": () => {
                frame.height = "150";
              },
              callback: finish,
              "error-callback": () => {
                fail();
                return true;
              },
              "expired-callback": fail,
              "timeout-callback": fail,
              "unsupported-callback": fail,
            });
            if (finished) removeWidget();
          } catch {
            fail();
          }
        });
      } catch {
        fail();
      }
    }

    function loaded() {
      const target = frame.contentDocument?.body;
      if (target && frame.contentWindow?.turnstile) render(frame.contentWindow.turnstile, target);
      else fail();
    }

    function loadScript() {
      const doc = frame.contentDocument;
      if (!doc?.body) return fail();
      script = doc.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.addEventListener("load", loaded, { once: true });
      script.addEventListener("error", fail, { once: true });
      doc.head.append(script);
    }

    signal.addEventListener("abort", fail, { once: true });
    if (signal.aborted) return fail();
    frame.title = "ゲストの安全確認";
    frame.referrerPolicy = "no-referrer";
    frame.width = "160";
    frame.height = "0";
    frame.addEventListener("load", loadScript, { once: true });
    frame.addEventListener("error", fail, { once: true });
    frame.src = "/guest-check.html";
    container.append(frame);
  });
}
