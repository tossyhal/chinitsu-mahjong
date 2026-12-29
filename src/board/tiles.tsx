import { For, Show } from "solid-js";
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

type Stem = readonly [x: number, y: number, angle?: number];
const pair = (y: number): Stem[] => [
  [9, y],
  [27, y],
];
const triple = (y: number): Stem[] => [
  [7, y],
  [18, y],
  [29, y],
];
const stems: Record<Rank, Stem[]> = {
  1: [],
  2: [
    [18, 13],
    [18, 35],
  ],
  3: [[18, 11], ...pair(35)],
  4: [...pair(13), ...pair(35)],
  5: [...pair(10), [18, 24], ...pair(38)],
  6: [...pair(9), ...pair(24), ...pair(39)],
  7: [[18, 9], ...triple(24), ...triple(39)],
  8: [
    [6, 13, -15],
    [14, 13, 15],
    [22, 13, -15],
    [30, 13, 15],
    [6, 35, 15],
    [14, 35, -15],
    [22, 35, 15],
    [30, 35, -15],
  ],
  9: [...triple(9), ...triple(24), ...triple(39)],
};

export function TileFace(props: { rank: Rank }) {
  return (
    <svg class="board-tile-face" viewBox="0 0 36 48" aria-hidden="true" fill="#00594c">
      <Show when={props.rank === 1}>
        <path d="M3 13 13 5C22-1 27 9 24 16L33 29 22 26 10 45 15 26 18 16Q18 9 13 11Z" />
        <path fill="#c63321" d="M5 16Q20 19 22 32 8 29 5 16M21 33 25 44 19 40 13 45Z" />
        <circle cx="18" cy="7.5" r="1.8" fill="#fff9e9" />
      </Show>
      <For each={stems[props.rank]}>
        {([x, y, angle = 0]) => (
          <g
            transform={`translate(${x} ${y}) rotate(${angle}) scale(${props.rank <= 4 ? "1.18 1.4" : props.rank === 8 ? "0.68 1.16" : "0.9 1"})`}
            fill={
              (props.rank === 5 && y === 24) ||
              (props.rank === 7 && y === 9) ||
              (props.rank === 9 && x === 18)
                ? "#bb3421"
                : undefined
            }
          >
            <path d="M-3.7-6H3.7V-4H3V-1H3.7V1H3V4H3.7V6H-3.7V4H-3V1H-3.7V-1H-3V-4H-3.7Z" />
            <path stroke="#fff9e9" stroke-width="1.4" d="M0-4.5V-1.5M0 1.5V4.5" />
          </g>
        )}
      </For>
    </svg>
  );
}
