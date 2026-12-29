import { renderToString } from "solid-js/web";
import { expect, it } from "vitest";
import { Lobby } from "./Lobby";
import type { LobbyProps, RoomView } from "./protocol";

const room: RoomView = {
  roomId: "room-1",
  mode: "deathmatch",
  status: "waiting",
  expiresAt: 1_700_000_000_000,
  revision: 1,
  seat: "A",
  names: { A: "部屋主", B: null },
  ready: { A: false, B: false },
};
const preview = {
  roomId: "room-1",
  nickname: "部屋主",
  expiresAt: 1_700_000_000_000,
  mode: "deathmatch" as const,
};

function render(overrides: Partial<LobbyProps> = {}) {
  const props: LobbyProps = {
    session: { nickname: "自分" },
    room: null,
    invitation: null,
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
  return renderToString(() => <Lobby {...props} />).replace(/<!--.*?-->/g, "");
}

it("ロビーは仮画面の案内を出さず、対局・招待・設定を区別する", () => {
  const html = render();
  expect(html).not.toContain("動作検証");
  expect(html).toContain("対局を始める");
  expect(html).toContain("招待コード");
  expect(html).toContain("<summary>設定</summary>");
  expect(html).toContain("名前を変更");
  expect(html).toContain("操作設定");
  expect(html).toContain("いずれかが飛ぶまで");
  expect(render({ preview: { ...preview, mode: "east" } })).toContain("東1局・東2局");
  expect(render({ preview: { ...preview, mode: "half" } })).toContain("東・南の全4局");
  expect(render({ room })).not.toContain("動作検証");
  expect(render({ preview })).not.toContain("動作検証");
});
