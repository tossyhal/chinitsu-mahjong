import {
  createComputed,
  createMemo,
  createSignal,
  For,
  Show,
  Switch,
  Match,
  onCleanup,
  onMount,
} from "solid-js";
import { loadInputSettings } from "../input-settings";
import { createGesture } from "./gesture";
import type { BoardSnapshot, ConfirmedInput, Rank, Seat } from "./protocol";
import {
  decisionKey,
  discardAllowed,
  initialInteraction,
  permissions,
  selectionCount,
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

const additionalActions = [
  ["tenpai", "聴牌"],
  ["noten", "ノーテン"],
  ["nextHand", "次局へ"],
  ["offerDraw", "引き分けを提案"],
  ["acceptDraw", "引き分けを承認"],
] as const;

const modeNames = { deathmatch: "デスマッチ", east: "東風戦", half: "半荘戦" } as const;

const yakuNames: Record<string, string> = {
  riichi: "リーチ",
  ippatsu: "一発",
  menzen_tsumo: "門前清自摸和",
  pinfu: "平和",
  iipeikou: "一盃口",
  tanyao: "断么九",
  rinshan: "嶺上開花",
  haitei: "海底摸月",
  houtei: "河底撈魚",
  double_riichi: "ダブルリーチ",
  chiitoitsu: "七対子",
  toitoi: "対々和",
  sanankou: "三暗刻",
  sankantsu: "三槓子",
  ittsu: "一気通貫",
  ryanpeikou: "二盃口",
  junchan: "純全帯么九",
  chinitsu: "清一色",
  heavenly_hand: "天和",
  earthly_hand: "地和",
  four_concealed_triplets: "四暗刻",
  suukantsu: "四槓子",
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
  invalid_kan: "誤槓",
} as const;

const meldNames = {
  chi: "チー",
  pon: "ポン",
  openKan: "大明槓",
  closedKan: "暗槓",
  addedKan: "加槓",
} as const;

function ReadonlyTile(props: {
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

function Melds(props: { melds: BoardSnapshot["board"]["players"][Seat]["melds"] }) {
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

function DecisionClock(props: { snapshot: BoardSnapshot; connected: boolean }) {
  const [now, setNow] = createSignal(Date.now());
  onMount(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 250);
    onCleanup(() => window.clearInterval(tick));
  });
  const clock = createMemo(() => {
    const d = props.snapshot.decision;
    if (!d) return;
    const shared = d.phase === "declaration" || d.phase === "interval";
    const remaining = Math.max(0, d.deadline - Math.max(d.openedAt, now()));
    const reserve = shared ? 0 : Math.min(remaining, props.snapshot.reserveMs[d.seat]);
    return {
      label:
        d.phase === "declaration"
          ? "流局申告"
          : d.phase === "interval"
            ? "局間"
            : d.seat === props.snapshot.board.seat
              ? "あなたの判断"
              : "相手の判断待ち",
      basic: Math.ceil((remaining - reserve) / 1000),
      reserve: shared ? null : Math.ceil(reserve / 1000),
    };
  });
  return (
    <div class="board-clock">
      <strong role="status" class="board-connection">
        {props.connected ? (clock()?.label ?? "局終了") : "切断中・操作できません"}
      </strong>
      <Show when={clock()}>
        {(time) => (
          <>
            <b>残り 約{time().basic}秒</b>
            <Show when={time().reserve !== null}>
              <span>＋ 考慮 {time().reserve}秒</span>
            </Show>
            <small>通信により受付時刻とずれます</small>
          </>
        )}
      </Show>
    </div>
  );
}

function PublicPlayer(props: { snapshot: BoardSnapshot; seat: Seat; label: string }) {
  const opponent = () => props.seat !== props.snapshot.board.seat;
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
    <section
      class="board-player"
      classList={{ "board-opponent": opponent(), "board-self": !opponent() }}
      aria-label={`${props.label}の公開情報`}
    >
      <div class="board-player-heading">
        <strong>{props.label}</strong>
        <span class="board-seat">{props.snapshot.board.dealer === props.seat ? "親" : "子"}</span>
        <b>{player().points.toLocaleString("ja-JP")}点</b>
        <Show when={player().riichi}>
          <span class="board-seat">リーチ</span>
        </Show>
        <span class="board-count">手牌 {player().handCount}枚</span>
        <Show
          when={
            props.snapshot.board.status === "ongoing" &&
            props.snapshot.decision?.seat !== props.seat
          }
        >
          <span>考慮 {Math.ceil(props.snapshot.reserveMs[props.seat] / 1000)}秒</span>
        </Show>
      </div>
      <Show when={"hand" in props.snapshot.board}>
        <div class="board-rack">
          <Show when={opponent()}>
            <div class="board-backs" aria-hidden="true">
              <For each={Array.from({ length: player().handCount }, (_, i) => i)}>
                {() => <i />}
              </For>
            </div>
          </Show>
          <Melds melds={player().melds} />
        </div>
      </Show>
      <div class="board-tile-row board-river" role="group" aria-label={`${props.label}の捨て牌`}>
        <For each={player().river}>
          {(tile, index) => (
            <ReadonlyTile rank={tile.rank} claimed={tile.claimed} latest={latest(index())} />
          )}
        </For>
      </div>
    </section>
  );
}

export function Settlement(props: { snapshot: BoardSnapshot }) {
  const board = () => props.snapshot.board;
  const seatName = (seat: Seat) => (seat === board().seat ? "自分" : "相手");
  const settled = () => {
    const current = board();
    return current.status === "win_settled" ||
      current.status === "chombo" ||
      current.status === "draw_settled"
      ? current
      : undefined;
  };
  return (
    <Switch>
      <Match when={board().status === "draw_pending"}>
        <section class="board-result" aria-live="polite">
          <h2>流局・精算保留</h2>
          <p>両者の申告後に精算します。</p>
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
                  : outcome.kind === "chombo"
                    ? `${seatName(outcome.offender)}のチョンボ`
                    : outcome.offenders.length > 0
                      ? "流局・虚偽申告によるチョンボ"
                      : "流局"}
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
              <Show when={outcome.kind === "draw"}>
                {outcome.kind === "draw" && (
                  <>
                    <p>
                      申告：自分 {outcome.declared[result.seat] ? "聴牌" : "ノーテン"} / 相手{" "}
                      {outcome.declared[result.seat === "A" ? "B" : "A"] ? "聴牌" : "ノーテン"}
                    </p>
                    <Show when={outcome.offenders.length > 0}>
                      <p>虚偽申告：{outcome.offenders.map(seatName).join("・")}</p>
                    </Show>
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
                    <Melds melds={result.players[seat].melds} />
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
  const settings = loadInputSettings();
  const [notice, setNotice] = createSignal("");
  const gesture = createGesture(settings, setNotice);
  const connected = createMemo(() => props.connected);
  const renderId = createMemo(() => ({ key: key(), connected: connected() }));
  createComputed(() => {
    renderId();
    gesture.restart();
  });

  createComputed(() => {
    const snapshot = props.snapshot;
    const connected = props.connected;
    setState(
      (previous) => transition(previous, { type: "sync" }, snapshot, connected, settings).state,
    );
    setError("");
  });

  onMount(() => {
    let width = window.innerWidth;
    let landscape = window.innerWidth > window.innerHeight;
    const interrupt = () => {
      gesture.restart();
      dispatch({ type: "cancel", key: key() });
    };
    const resize = () => {
      const nextLandscape = window.innerWidth > window.innerHeight;
      if (width !== window.innerWidth || landscape !== nextLandscape) interrupt();
      width = window.innerWidth;
      landscape = nextLandscape;
    };
    window.addEventListener("resize", resize);
    window.addEventListener("orientationchange", interrupt);
    window.addEventListener("blur", interrupt);
    document.addEventListener("visibilitychange", interrupt);
    onCleanup(() => {
      gesture.cancel();
      window.removeEventListener("resize", resize);
      window.removeEventListener("orientationchange", interrupt);
      window.removeEventListener("blur", interrupt);
      document.removeEventListener("visibilitychange", interrupt);
    });
  });

  function dispatch(event: Event) {
    gesture.cancel();
    const result = transition(state(), event, props.snapshot, props.connected, settings);
    if (!result.effect) {
      setState(result.state);
      return;
    }
    let operationId: string;
    try {
      operationId = crypto.randomUUID();
    } catch {
      setState({ ...result.state, sent: false, sentAction: null, operationId: null });
      setError("操作IDを生成できません。安全な接続を確認してください。");
      return;
    }
    const decision = props.snapshot.decision;
    if (!decision) return;
    setState({ ...result.state, operationId });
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

  function dispatchFrom(
    epoch: ReturnType<typeof renderId>,
    event: Exclude<Event, { type: "sync" }>,
  ) {
    if (epoch !== renderId() || (event.type !== "cancel" && gesture.blocked())) return;
    dispatch(event);
  }

  function DeclarationButton(button: {
    label: string;
    disabled: boolean;
    applyMethod: boolean;
    activate: () => void;
  }) {
    const hold = () => button.applyMethod && settings.declaration === "hold";
    function clearSelection() {
      const action = state().draft?.action;
      if (action === "draw" || action === "discard") dispatch({ type: "cancel", key: key() });
    }
    function start(target: HTMLButtonElement, source: number | "Enter" | " ") {
      if (gesture.blocked()) return;
      clearSelection();
      gesture.start(target, source, button.activate);
    }
    return (
      <button
        type="button"
        disabled={button.disabled}
        onClick={(event) => {
          if (!button.applyMethod) return button.activate();
          if (gesture.blocked()) return;
          if (settings.declaration === "double") clearSelection();
          gesture.click(event.currentTarget, button.activate);
        }}
        onPointerDown={(event) => {
          if (!hold() || !event.isPrimary || event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          start(event.currentTarget, event.pointerId);
        }}
        onPointerMove={(event) => {
          if (!hold()) return;
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
          gesture.move(
            event.pointerId,
            event.clientX >= left &&
              event.clientX < right &&
              event.clientY >= top &&
              event.clientY < bottom,
          );
        }}
        onPointerUp={(event) => gesture.release(event.pointerId)}
        onPointerCancel={(event) => gesture.release(event.pointerId)}
        onLostPointerCapture={(event) => gesture.release(event.pointerId)}
        onContextMenu={(event) => {
          if (hold()) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (!hold() || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          if (!event.repeat) start(event.currentTarget, event.key);
        }}
        onKeyUp={(event) => {
          if (event.key === "Enter" || event.key === " ") gesture.release(event.key);
        }}
        onBlur={(event) => gesture.blur(event.currentTarget)}
      >
        {button.label}
      </button>
    );
  }

  const selectable = (id: string) => {
    const draft = state().draft;
    if (state().sent) return false;
    if (draft && draft.action !== "discard")
      return selectionCount(draft.action) > 0 && allowed()[draft.action];
    return allowed().discard && discardAllowed(props.snapshot, id);
  };
  const draftName = () => {
    const action = state().draft?.action;
    if (action === "openKan" || action === "closedKan" || action === "addedKan")
      return meldNames[action];
    return [...actions, ...additionalActions].find(([id]) => id === action)?.[1] ?? "";
  };
  const needed = () => {
    const draft = state().draft;
    return draft ? selectionCount(draft.action) : 0;
  };
  const selectedPon = () => {
    const draft = state().draft;
    if (draft?.action !== "addedKan") return "";
    const board = props.snapshot.board;
    const meld = board.players[board.seat].melds.find((_, index) => String(index) === draft.ponId);
    return meld ? tileName(meld.tiles[0]) : "";
  };
  const handLabel = () => {
    const { mode, handNumber } = props.snapshot;
    if (!mode || handNumber === undefined) return "";
    if (mode === "deathmatch" || handNumber > (mode === "east" ? 2 : 4)) return `第${handNumber}局`;
    return `${handNumber <= 2 ? "東" : "南"}${((handNumber - 1) % 2) + 1}局`;
  };
  const kanDeclaration = () => {
    const board = props.snapshot.board;
    return board.status === "ongoing" && board.phase.kind === "robKan" ? board.phase : undefined;
  };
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
      class="board"
      aria-label="対局盤"
      onKeyDown={(event) => {
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
        if (event.key === "Escape") dispatch({ type: "cancel", key: key() });
      }}
    >
      <header class="board-header">
        <Show when={props.snapshot.mode}>{(mode) => <span>{modeNames[mode()]}</span>}</Show>
        <h1>{handLabel() || "対局盤"}</h1>
        <span>{props.snapshot.board.honba}本場</span>
        <span>供託 {props.snapshot.board.deposits}本</span>
      </header>
      <Show
        when={handBoard()}
        fallback={
          <div class="board-settled">
            <Settlement snapshot={props.snapshot} />
            <PublicPlayer snapshot={props.snapshot} seat={otherSeat()} label="相手" />
            <PublicPlayer snapshot={props.snapshot} seat={props.snapshot.board.seat} label="自分" />
          </div>
        }
      >
        <PublicPlayer snapshot={props.snapshot} seat={otherSeat()} label="相手" />
        <PublicPlayer snapshot={props.snapshot} seat={props.snapshot.board.seat} label="自分" />
      </Show>
      <DecisionClock snapshot={props.snapshot} connected={props.connected} />
      <Show when={renderId()} keyed>
        <Show when={handBoard()} keyed>
          {(board) => {
            const epoch = renderId();
            const renderKey = epoch.key;
            return (
              <section class="board-hand" aria-label="自分の手牌">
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
      <Show when={renderId()} keyed>
        {(epoch) => {
          const renderKey = epoch.key;
          return (
            <section class="board-controls" aria-label="対局操作">
              <div class="board-actions">
                <For each={actions}>
                  {([action, label]) => (
                    <DeclarationButton
                      label={label}
                      applyMethod={action === "tsumo" || action === "ron"}
                      disabled={state().sent || !allowed()[action]}
                      activate={() =>
                        dispatchFrom(epoch, { type: "action", key: renderKey, action })
                      }
                    />
                  )}
                </For>
              </div>
              <div class="board-control-line board-wall">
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
                  <svg
                    width="30"
                    height="24"
                    viewBox="0 0 30 24"
                    aria-hidden="true"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="1.6"
                  >
                    <rect x="2" y="3" width="8" height="18" rx="1.5" />
                    <rect x="11" y="3" width="8" height="18" rx="1.5" />
                    <rect x="20" y="3" width="8" height="18" rx="1.5" />
                  </svg>
                  <span>
                    山 {props.snapshot.board.wallRemaining}枚
                    <Show when={allowed().pass || allowed().draw}>
                      <small>{allowed().pass ? "見送り" : "見送り・摸牌"}</small>
                    </Show>
                  </span>
                </button>
              </div>
              <div class="board-strip">
                <div class="board-feedback">
                  <Show when={kanDeclaration()} keyed>
                    {(phase) => (
                      <div class="board-announcement" aria-label="加槓宣言牌">
                        <span>
                          {phase.declarer === props.snapshot.board.seat ? "自分" : "相手"}
                          の加槓宣言牌
                        </span>
                        <ReadonlyTile rank={phase.rank} kanDeclaration />
                      </div>
                    )}
                  </Show>
                  <Show
                    when={
                      props.snapshot.board.status === "ongoing" &&
                      props.snapshot.board.phase.kind === "response" &&
                      props.snapshot.board.phase.riichiPending
                    }
                  >
                    <strong>リーチ宣言牌への応答中</strong>
                  </Show>
                  <span aria-live="polite">
                    {notice() ||
                      (state().sent
                        ? "受付結果を待っています"
                        : state().draft?.action === "discard"
                          ? "同じ牌をもう一度押して打牌"
                          : state().draft?.action === "draw"
                            ? "山をもう一度押して摸牌"
                            : settings.declaration === "hold"
                              ? `宣言は${settings.holdMs / 1000}秒長押し`
                              : settings.declaration === "double"
                                ? "宣言はダブルタップ"
                                : settings.declaration === "immediate"
                                  ? "宣言は即時確定"
                                  : "")}
                  </span>
                  <Show when={error()}>
                    <p class="board-error" role="alert">
                      {error()}
                    </p>
                  </Show>
                </div>
                <Show when={props.snapshot.board.status === "draw_pending"}>
                  <div class="board-control-line" aria-label="流局申告">
                    <Show
                      when={
                        props.snapshot.board.players[props.snapshot.board.seat].riichi ||
                        (props.snapshot.decision?.phase === "declaration" &&
                          props.snapshot.decision.submitted)
                      }
                      fallback={<Settlement snapshot={props.snapshot} />}
                    >
                      <span>
                        {props.snapshot.board.players[props.snapshot.board.seat].riichi
                          ? "リーチのため聴牌を開示します"
                          : "相手の確定を待っています"}
                        <Show
                          when={
                            props.snapshot.decision?.phase === "declaration" &&
                            props.snapshot.decision.submitted
                          }
                        >
                          （申告済み）
                        </Show>
                      </span>
                    </Show>
                    <For each={additionalActions.slice(0, 2)}>
                      {([action, label]) => (
                        <DeclarationButton
                          label={label}
                          applyMethod={true}
                          disabled={state().sent || !allowed()[action]}
                          activate={() =>
                            dispatchFrom(epoch, { type: "action", key: renderKey, action })
                          }
                        />
                      )}
                    </For>
                  </div>
                </Show>
                <Show when={props.snapshot.decision?.phase === "interval"}>
                  <div class="board-control-line" aria-label="局間の操作">
                    <span>
                      {props.snapshot.decision?.phase === "interval" &&
                      props.snapshot.decision.submitted
                        ? "次局の判断は確定済みです"
                        : props.snapshot.decision?.phase === "interval" &&
                            props.snapshot.decision.drawOfferedBy
                          ? `${props.snapshot.decision.drawOfferedBy === props.snapshot.board.seat ? "自分" : "相手"}が引き分けを提案`
                          : "局間"}
                    </span>
                    <For each={additionalActions.slice(2)}>
                      {([action, label]) => (
                        <Show when={action === "nextHand" || props.snapshot.mode === "deathmatch"}>
                          <button
                            type="button"
                            disabled={state().sent || !allowed()[action]}
                            onClick={() =>
                              dispatchFrom(epoch, { type: "action", key: renderKey, action })
                            }
                          >
                            {label}
                          </button>
                        </Show>
                      )}
                    </For>
                  </div>
                </Show>
                <div class="board-draft">
                  <Show when={state().draft?.action === "kan"}>
                    <div class="board-confirm" role="dialog" aria-label="カンの種類を選択">
                      <div class="board-confirm-actions board-kan-choices">
                        <Show when={allowed().openKan}>
                          <button
                            type="button"
                            onClick={() =>
                              dispatchFrom(epoch, {
                                type: "action",
                                key: renderKey,
                                action: "openKan",
                              })
                            }
                          >
                            大明槓
                          </button>
                        </Show>
                        <Show when={allowed().closedKan}>
                          <button
                            type="button"
                            onClick={() =>
                              dispatchFrom(epoch, {
                                type: "action",
                                key: renderKey,
                                action: "closedKan",
                              })
                            }
                          >
                            暗槓
                          </button>
                        </Show>
                        <Show when={allowed().addedKan}>
                          <For each={props.snapshot.board.players[props.snapshot.board.seat].melds}>
                            {(meld, index) => (
                              <Show when={meld.kind === "pon"}>
                                <button
                                  type="button"
                                  onClick={() =>
                                    dispatchFrom(epoch, {
                                      type: "addedKan",
                                      key: renderKey,
                                      ponId: String(index()),
                                    })
                                  }
                                >
                                  加槓 {tileName(meld.tiles[0])}
                                </button>
                              </Show>
                            )}
                          </For>
                        </Show>
                        <button
                          type="button"
                          onClick={() => dispatchFrom(epoch, { type: "cancel", key: renderKey })}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  </Show>
                  <Show
                    when={
                      state().draft &&
                      state().draft?.action !== "discard" &&
                      state().draft?.action !== "draw" &&
                      state().draft?.action !== "kan"
                    }
                  >
                    <div class="board-confirm" role="dialog" aria-label={`${draftName()}の確認`}>
                      <div>
                        <strong>{draftName()}</strong>
                        <Show when={selectedPon()}>{(pon) => <span>　ポン {pon()}</span>}</Show>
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
                        <DeclarationButton
                          label={`${draftName()}を確定`}
                          applyMethod={needed() > 0}
                          disabled={state().draft?.tileIds.length !== needed()}
                          activate={() => dispatchFrom(epoch, { type: "confirm", key: renderKey })}
                        />
                      </div>
                    </div>
                  </Show>
                  <Show
                    when={state().draft?.action === "discard" || state().draft?.action === "draw"}
                  >
                    <button
                      type="button"
                      onClick={() => dispatchFrom(epoch, { type: "cancel", key: renderKey })}
                    >
                      選択を取消
                    </button>
                  </Show>
                </div>
              </div>
            </section>
          );
        }}
      </Show>
    </main>
  );
}
