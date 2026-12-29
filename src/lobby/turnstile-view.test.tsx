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

it("設定時だけ初回ゲスト作成の確認を案内し、再訪や未設定では表示しない", () => {
  const guest = render({ turnstileSiteKey: "public-sitekey" });
  expect(guest).toContain("初回のみ安全確認");
  expect(guest).not.toContain("challenges.cloudflare.com");
  expect(render()).not.toContain("初回のみ安全確認");
  expect(
    render({ session: { nickname: "自分" }, turnstileSiteKey: "public-sitekey" }),
  ).not.toContain("初回のみ安全確認");
});
