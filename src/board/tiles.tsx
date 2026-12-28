import { For } from "solid-js";
import type { Rank } from "./protocol";

const names = ["一索", "二索", "三索", "四索", "五索", "六索", "七索", "八索", "九索"] as const;

const readings = [
  "イーソー",
  "リャンソー",
  "サンソー",
  "スーソー",
  "ウーソー",
  "ローソー",
  "チーソー",
  "パーソー",
  "キューソー",
] as const;

export function tileName(rank: Rank) {
  return names[rank - 1];
}

export function tileReading(rank: Rank) {
  return `${tileName(rank)}（${readings[rank - 1]}）`;
}

const positions: Record<Rank, readonly (readonly [number, number])[]> = {
  1: [[15, 23]],
  2: [
    [15, 12],
    [15, 34],
  ],
  3: [
    [15, 8],
    [15, 23],
    [15, 38],
  ],
  4: [
    [8, 12],
    [22, 12],
    [8, 34],
    [22, 34],
  ],
  5: [
    [8, 10],
    [22, 10],
    [15, 23],
    [8, 36],
    [22, 36],
  ],
  6: [
    [8, 8],
    [22, 8],
    [8, 23],
    [22, 23],
    [8, 38],
    [22, 38],
  ],
  7: [
    [7, 8],
    [15, 8],
    [23, 8],
    [15, 23],
    [7, 38],
    [15, 38],
    [23, 38],
  ],
  8: [
    [7, 8],
    [15, 8],
    [23, 8],
    [9, 23],
    [21, 23],
    [7, 38],
    [15, 38],
    [23, 38],
  ],
  9: [
    [7, 8],
    [15, 8],
    [23, 8],
    [7, 23],
    [15, 23],
    [23, 23],
    [7, 38],
    [15, 38],
    [23, 38],
  ],
};

export function TileFace(props: { rank: Rank }) {
  return (
    <svg class="board-tile-face" viewBox="0 0 30 46" aria-hidden="true">
      <For each={positions[props.rank]}>
        {([x, y], index) => (
          <g
            transform={`translate(${x} ${y})`}
            class={index() === 0 ? "board-stem board-stem-accent" : "board-stem"}
          >
            <rect x="-2.4" y="-6" width="4.8" height="12" rx="2" />
            <path d="M-2 0h4" />
          </g>
        )}
      </For>
    </svg>
  );
}
