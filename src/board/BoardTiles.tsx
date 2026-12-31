import { For, Show } from "solid-js";
import type { BoardSnapshot, Rank, Seat } from "./protocol";
import { TileFace, tileReading } from "./tiles";

export const meldNames = {
  chi: "チー",
  pon: "ポン",
  openKan: "大明槓",
  closedKan: "暗槓",
  addedKan: "加槓",
} as const;

export function ReadonlyTile(props: {
  rank: Rank;
  claimed?: boolean;
  latest?: boolean;
  kanDeclaration?: boolean;
}) {
  return (
    <span
      class="board-tile board-tile-small"
      classList={{ "board-tile-claimed": props.claimed, "board-tile-latest": props.latest }}
      role="img"
      aria-label={`${tileReading(props.rank)}${props.claimed ? "、鳴かれた牌" : ""}${props.latest ? "、直前の捨て牌" : ""}${props.kanDeclaration ? "、加槓宣言牌" : ""}`}
    >
      <TileFace rank={props.rank} />
    </span>
  );
}

export function Melds(props: { melds: BoardSnapshot["board"]["players"][Seat]["melds"] }) {
  return (
    <Show when={props.melds.length > 0}>
      <div class="board-melds">
        <For each={props.melds}>
          {(meld) => (
            <div>
              <span class="board-caption">{meldNames[meld.kind]}</span>
              <div class="board-meld" role="group" aria-label={meldNames[meld.kind]}>
                <For each={meld.tiles}>{(rank) => <ReadonlyTile rank={rank} />}</For>
              </div>
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
