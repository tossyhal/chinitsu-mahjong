import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Lobby } from "./Lobby";
import type { LobbyProps } from "./protocol";

function render(overrides: Partial<LobbyProps> = {}) {
  const props: LobbyProps = {
    session: null,
    invitation: null,
    room: null,
    preview: null,
    connected: true,
    busy: false,
    error: "",
    statistics: { status: "closed" },
    onCommand: () => {},
    onOpenStatistics: () => {},
    onCloseStatistics: () => {},
    ...overrides,
  };
  return renderToString(() => <Lobby {...props} />);
}

it("公開βだけ、開始前にCookieの期限と戦績の自動削除を分けて案内する", () => {
  const guest = render({ guestBeta: true });
  expect(guest).toContain("Cookieは発行から30日");
  expect(guest).toContain("最終利用から30日経過後に自動削除");
  expect(guest).toContain("試遊版の戦績は引き継ぎません");
  expect(guest).toContain("操作設定は端末に残ります");
  expect(guest).toContain("結果は対戦終了から30分");
  expect(guest).toContain("期限を設けず");
  expect(guest).toContain("アカウント用DBは7日、卓は30日");
  expect(render({ turnstileSiteKey: "public-sitekey" })).not.toContain("自動削除");
});

it("設定時だけ初回ゲスト作成の確認を案内し、再訪や未設定では表示しない", () => {
  const guest = render({ turnstileSiteKey: "public-sitekey" });
  expect(guest).toContain("初回のみ安全確認");
  expect(guest).not.toContain("challenges.cloudflare.com");
  expect(render()).not.toContain("初回のみ安全確認");
  expect(
    render({ session: { nickname: "自分" }, turnstileSiteKey: "public-sitekey" }),
  ).not.toContain("初回のみ安全確認");
});
