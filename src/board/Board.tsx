import { createComputed, createMemo, createSignal, For, Show, Switch, Match } from "solid-js";
import type { BoardSnapshot, ConfirmedInput, Rank, Seat } from "./protocol";
import {
  decisionKey,
  discardAllowed,
  initialInteraction,
  permissions,
  transition,
  type Event,
} from "./interaction";
import { TileFace, tileName, tileReading } from "./tiles";
import "./board.css";

const actions = [
  ["reach", "リーチ"],
  ["tsumo", "ツモ"],
  ["ron", "ロン"],
  ["chi", "チー"],
  ["pon", "ポン"],
  ["kan", "カン"],
] as const;

const yakuNames: Record<string, string> = {
  riichi: "リーチ",
  ippatsu: "一発",
  menzen_tsumo: "門前清自摸和",
  pinfu: "平和",
  iipeikou: "一盃口",
  tanyao: "断么九",
  haitei: "海底摸月",
  houtei: "河底撈魚",
  double_riichi: "ダブルリーチ",
  chiitoitsu: "七対子",
  toitoi: "対々和",
  sanankou: "三暗刻",
  ittsu: "一気通貫",
  ryanpeikou: "二盃口",
  junchan: "純全帯么九",
  chinitsu: "清一色",
  heavenly_hand: "天和",
  earthly_hand: "地和",
  four_concealed_triplets: "四暗刻",
  all_green: "緑一色",
  nine_gates: "九蓮宝燈",
  four_concealed_triplets_single_wait: "四暗刻単騎",
  pure_nine_gates: "純正九蓮宝燈",
};
const chomboNames = {
  invalid_tsumo: "誤ツモ",
  invalid_ron: "誤ロン",
  noten_riichi: "ノーテンリーチ",
  invalid_call: "誤鳴き",
} as const;

function ReadonlyTile(props: { rank: Rank; claimed?: boolean; latest?: boolean }) {
  return (
    <span
      class="board-tile board-tile-small"
      classList={{ "board-tile-claimed": props.claimed, "board-tile-latest": props.latest }}
      role="img"
      aria-label={`${tileReading(props.rank)}${props.claimed ? "、鳴かれた牌" : ""}${props.latest ? "、直前の捨て牌" : ""}`}
    >
      <TileFace rank={props.rank} />
    </span>
  );
}

function PublicPlayer(props: { snapshot: BoardSnapshot; seat: Seat; label: string }) {
  const player = () => props.snapshot.board.players[props.seat];
  const latest = (index: number) => {
    const board = props.snapshot.board;
    return (
      board.status === "ongoing" &&
      board.phase.kind === "response" &&
      board.phase.discarder === props.seat &&
      index === player().river.length - 1
    );
  };
  return (
    <section class="board-player" aria-label={`${props.label}の公開情報`}>
      <div class="board-player-heading">
        <strong>
          {props.label}
          {props.snapshot.board.dealer === props.seat ? "（親）" : ""}
        </strong>
        <span>{player().points.toLocaleString("ja-JP")}点</span>
        <span>手牌 {player().handCount}枚</span>
        <Show when={player().riichi}>
          <span>リーチ</span>
        </Show>
      </div>
      <div class="board-public-area">
        <div>
          <span class="board-caption">河</span>
          <div class="board-tile-row" aria-label={`${props.label}の捨て牌`}>
            <For each={player().river}>
              {(tile, index) => (
                <ReadonlyTile rank={tile.rank} claimed={tile.claimed} latest={latest(index())} />
              )}
            </For>
          </div>
        </div>
        <Show when={player().melds.length > 0}>
          <div>
            <span class="board-caption">副露</span>
            <div class="board-melds">
              <For each={player().melds}>
                {(meld) => (
                  <div class="board-meld" aria-label={meld.kind === "chi" ? "チー" : "ポン"}>
                    <For each={meld.tiles}>{(rank) => <ReadonlyTile rank={rank} />}</For>
                  </div>
                )}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </section>
  );
}

export function Settlement(props: { snapshot: BoardSnapshot }) {
  const board = () => props.snapshot.board;
  const seatName = (seat: Seat) => (seat === board().seat ? "自分" : "相手");
  const settled = () => {
    const current = board();
    return current.status === "win_settled" || current.status === "chombo" ? current : undefined;
  };
  return (
    <Switch>
      <Match when={board().status === "draw_pending"}>
        <section class="board-result" aria-live="polite">
          <h2>流局・精算保留</h2>
          <p>流局申告と精算はまだ実装されていません。</p>
        </section>
      </Match>
      <Match when={settled()} keyed>
        {(result) => {
          const outcome = result.outcome;
          return (
            <section class="board-result" aria-label="局の精算" aria-live="polite">
              <h2>
                {outcome.kind === "win"
                  ? `${seatName(outcome.winner)}の${outcome.method === "tsumo" ? "ツモ" : "ロン"}`
                  : `${seatName(outcome.offender)}のチョンボ`}
              </h2>
              <Show
                when={outcome.kind === "win"}
                fallback={
                  outcome.kind === "chombo" ? (
                    <p>
                      {chomboNames[outcome.reason]}・支払い{" "}
                      {outcome.payment.toLocaleString("ja-JP")}点
                    </p>
                  ) : null
                }
              >
                {outcome.kind === "win" && (
                  <>
                    <p>
                      和了牌{" "}
                      <span class="board-result-tile">
                        <ReadonlyTile rank={outcome.rank} />
                      </span>
                    </p>
                    <p>
                      {outcome.scoring.kind === "normal"
                        ? `${outcome.scoring.yaku.map((name) => yakuNames[name] ?? name).join("・")} / ${outcome.scoring.han}翻`
                        : `${outcome.scoring.yakuman.map((name) => yakuNames[name] ?? name).join("・")} / 役満${outcome.scoring.multiplier}倍`}
                    </p>
                    <p>
                      支払い {outcome.scoring.payment.toLocaleString("ja-JP")}点・供託受取{" "}
                      {outcome.scoring.depositPoints.toLocaleString("ja-JP")}点
                    </p>
                  </>
                )}
              </Show>
              <p>
                局開始からの増減：自分 {outcome.delta[result.seat] > 0 ? "+" : ""}
                {outcome.delta[result.seat].toLocaleString("ja-JP")}点 / 相手{" "}
                {outcome.delta[result.seat === "A" ? "B" : "A"] > 0 ? "+" : ""}
                {outcome.delta[result.seat === "A" ? "B" : "A"].toLocaleString("ja-JP")}点
              </p>
              <For each={[result.seat === "A" ? "B" : "A", result.seat] as Seat[]}>
                {(seat) => (
                  <div class="board-revealed">
                    <span class="board-caption">{seatName(seat)}の手牌</span>
                    <div class="board-tile-row">
                      <For each={result.hands[seat]}>{(rank) => <ReadonlyTile rank={rank} />}</For>
                    </div>
                  </div>
                )}
              </For>
            </section>
          );
        }}
      </Match>
    </Switch>
  );
}

export function Board(props: {
  snapshot: BoardSnapshot;
  connected: boolean;
  onConfirm: (request: ConfirmedInput) => void;
}) {
  const [state, setState] = createSignal(initialInteraction);
  const [error, setError] = createSignal("");
  const key = createMemo(() => decisionKey(props.snapshot));
  const allowed = createMemo(() => permissions(props.snapshot, props.connected));
  const otherSeat = () => (props.snapshot.board.seat === "A" ? "B" : "A");
  const handBoard = () => {
    const board = props.snapshot.board;
    return board.status === "ongoing" || board.status === "draw_pending" ? board : undefined;
  };
  let connectionEpoch = 0;
  let previousConnection = props.connected;

  createComputed(() => {
    const snapshot = props.snapshot;
    const connected = props.connected;
    if (connected !== previousConnection) {
      connectionEpoch += 1;
      previousConnection = connected;
    }
    setState((previous) => transition(previous, { type: "sync" }, snapshot, connected).state);
    setError("");
  });

  function dispatch(event: Event) {
    const result = transition(state(), event, props.snapshot, props.connected);
    if (!result.effect) {
      setState(result.state);
      return;
    }
    let operationId: string;
    try {
      operationId = crypto.randomUUID();
    } catch {
      setState({ ...result.state, sent: false });
      setError("操作IDを生成できません。安全な接続を確認してください。");
      return;
    }
    const decision = props.snapshot.decision;
    if (!decision) return;
    setState(result.state);
    setError("");
    try {
      props.onConfirm({
        matchId: props.snapshot.matchId,
        handId: props.snapshot.handId,
        version: props.snapshot.version,
        receiptId: decision.receiptId,
        operationId,
        action: result.effect.action,
        tileIds: result.effect.tileIds,
      });
    } catch {
      setError("操作を送信できませんでした。接続と受付状況を確認してください。");
    }
  }

  function dispatchFrom(epoch: number, event: Event) {
    if (epoch === connectionEpoch) dispatch(event);
  }

  const selectable = (id: string) => {
    const draft = state().draft;
    if (state().sent) return false;
    if (draft && (draft.action === "reach" || draft.action === "chi" || draft.action === "pon"))
      return allowed()[draft.action];
    if (draft && draft.action !== "discard") return false;
    return allowed().discard && discardAllowed(props.snapshot, id);
  };
  const draftName = () => actions.find(([id]) => id === state().draft?.action)?.[1] ?? "";
  const needed = () =>
    state().draft?.action === "reach"
      ? 1
      : state().draft?.action === "chi" || state().draft?.action === "pon"
        ? 2
        : 0;
  const selectedNames = () => {
    const board = props.snapshot.board;
    if (board.status !== "ongoing" && board.status !== "draw_pending") return "";
    const tiles = [...board.hand.concealed, ...(board.hand.drawn ? [board.hand.drawn] : [])];
    return (state().draft?.tileIds ?? [])
      .map((id) => tiles.find((tile) => tile.id === id))
      .filter((tile) => tile !== undefined)
      .map((tile) => tileName(tile.rank))
      .join("・");
  };

  return (
    <main
      class="temporary-board"
      onKeyDown={(event) => {
        if (event.key === "Escape") dispatch({ type: "cancel", key: key() });
      }}
    >
      <header class="board-header">
        <div>
          <h1>仮対局盤</h1>
          <p>二人対戦・動作検証用</p>
        </div>
        <p class="board-connection" role="status">
          {props.connected ? "接続中" : "切断中・操作できません"}
        </p>
      </header>
      <div class="board-table-info">
        <span>山 {props.snapshot.board.wallRemaining}枚</span>
        <span>{props.snapshot.board.honba}本場</span>
        <span>供託 {props.snapshot.board.deposits}本</span>
        <Show when={props.snapshot.board.status === "ongoing" && props.snapshot.decision}>
          <span>
            {props.snapshot.decision?.seat === props.snapshot.board.seat
              ? "あなたの判断"
              : "相手の判断待ち"}
          </span>
        </Show>
        <Show
          when={
            props.snapshot.board.status === "ongoing" &&
            props.snapshot.board.phase.kind === "response" &&
            props.snapshot.board.phase.riichiPending
          }
        >
          <span>リーチ宣言牌への応答中</span>
        </Show>
        <Show when={props.snapshot.decision}>
          {(decision) => (
            <span>
              判断期限 {new Date(decision().deadline).toLocaleTimeString("ja-JP")}
              （通信遅延による差があります）
            </span>
          )}
        </Show>
      </div>
      <PublicPlayer snapshot={props.snapshot} seat={otherSeat()} label="相手" />
      <PublicPlayer snapshot={props.snapshot} seat={props.snapshot.board.seat} label="自分" />
      <Settlement snapshot={props.snapshot} />
      <Show when={JSON.stringify([key(), props.connected])} keyed>
        <Show when={handBoard()} keyed>
          {(board) => {
            const renderKey = key();
            const epoch = connectionEpoch;
            return (
              <section class="board-hand" aria-label="自分の手牌">
                <div class="board-hand-heading">
                  <h2>手牌</h2>
                  <span>
                    判断開始時の考慮時間 {Math.ceil(props.snapshot.reserveMs[board.seat] / 1000)}秒
                  </span>
                </div>
                <div class="board-own-tiles">
                  <For each={board.hand.concealed}>
                    {(tile) => (
                      <button
                        type="button"
                        class="board-tile board-tile-own"
                        disabled={!selectable(tile.id)}
                        aria-label={`手牌 ${tileReading(tile.rank)}`}
                        aria-pressed={state().draft?.tileIds.includes(tile.id) ?? false}
                        onClick={() =>
                          dispatchFrom(epoch, { type: "tile", key: renderKey, id: tile.id })
                        }
                      >
                        <TileFace rank={tile.rank} />
                      </button>
                    )}
                  </For>
                  <Show when={board.hand.drawn}>
                    {(tile) => (
                      <button
                        type="button"
                        class="board-tile board-tile-own board-tile-drawn"
                        disabled={!selectable(tile().id)}
                        aria-label={`ツモ牌 ${tileReading(tile().rank)}`}
                        aria-pressed={state().draft?.tileIds.includes(tile().id) ?? false}
                        onClick={() =>
                          dispatchFrom(epoch, { type: "tile", key: renderKey, id: tile().id })
                        }
                      >
                        <TileFace rank={tile().rank} />
                      </button>
                    )}
                  </Show>
                </div>
              </section>
            );
          }}
        </Show>
      </Show>
      <Show when={JSON.stringify([key(), props.connected])} keyed>
        {(_rendered) => {
          const renderKey = key();
          const epoch = connectionEpoch;
          return (
            <section class="board-controls" aria-label="対局操作">
              <div class="board-actions">
                <For each={actions}>
                  {([action, label]) => (
                    <button
                      type="button"
                      disabled={action === "kan" || state().sent || !allowed()[action]}
                      onClick={() => {
                        if (action !== "kan")
                          dispatchFrom(epoch, { type: "action", key: renderKey, action });
                      }}
                    >
                      {label}
                    </button>
                  )}
                </For>
              </div>
              <div class="board-control-line">
                <button
                  type="button"
                  disabled={state().sent || (!allowed().draw && !allowed().pass)}
                  onClick={() =>
                    dispatchFrom(epoch, {
                      type: "action",
                      key: renderKey,
                      action: allowed().pass ? "pass" : "draw",
                    })
                  }
                >
                  {allowed().pass ? "見送り" : "山を押して見送り・摸牌"}
                </button>
                <span aria-live="polite">
                  {state().sent
                    ? "受付結果を待っています"
                    : state().draft?.action === "discard"
                      ? "同じ牌をもう一度押して打牌"
                      : "カンは未実装です"}
                </span>
              </div>
              <Show when={state().draft && state().draft?.action !== "discard"}>
                <div class="board-confirm" role="dialog" aria-label={`${draftName()}の確認`}>
                  <div>
                    <strong>{draftName()}</strong>
                    <Show when={needed() > 0}>
                      <span>
                        　選択 {state().draft?.tileIds.length} / {needed()}枚 {selectedNames()}
                      </span>
                    </Show>
                  </div>
                  <div class="board-confirm-actions">
                    <button
                      type="button"
                      onClick={() => dispatchFrom(epoch, { type: "cancel", key: renderKey })}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={state().draft?.tileIds.length !== needed()}
                      onClick={() => dispatchFrom(epoch, { type: "confirm", key: renderKey })}
                    >
                      {draftName()}を確定
                    </button>
                  </div>
                </div>
              </Show>
              <Show when={state().draft?.action === "discard"}>
                <button
                  type="button"
                  onClick={() => dispatchFrom(epoch, { type: "cancel", key: renderKey })}
                >
                  選択を取消
                </button>
              </Show>
              <Show when={error()}>
                <p class="board-error" role="alert">
                  {error()}
                </p>
              </Show>
            </section>
          );
        }}
      </Show>
    </main>
  );
}
