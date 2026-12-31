import { createSignal, onCleanup, onMount, Show } from "solid-js";
import "./app.css";
import { SurrenderBoard } from "./board/SurrenderBoard";
import { createClient, guestBeta, type State } from "./client";
import { Lobby } from "./lobby/Lobby";
import { passkeysAvailable } from "./passkeys";
import { Result } from "./result/Result";
import { Rematch, type RematchProps } from "./result/Rematch";

export default function App() {
  const [state, setState] = createSignal<State>();
  const client = createClient(setState);
  onMount(() => {
    void client.start();
  });
  onCleanup(() => client.dispose());

  return (
    <Show
      when={state()}
      fallback={
        <main class="app-start">
          <h1>CHINITSU</h1>
          <p role="status">接続を確認しています。</p>
        </main>
      }
    >
      {(current) => {
        const connected = () => current().board.connection === "connected";
        const deletion = () => {
          const { session, finished } = current();
          if (!session || finished?.status !== "pending") return;
          return {
            session,
            passkeysAvailable: passkeysAvailable(),
            onConfirm: () => void client.run({ type: "requestDeletion" }),
          };
        };
        const rematch = (): RematchProps | undefined => {
          const { rematch: view, busy, error } = current();
          if (!view) return;
          return {
            view,
            busy,
            error,
            onAccept: () => void client.rematch("accept"),
            onDecline: () => void client.rematch("decline"),
            onRefresh: () => void client.rematch("status"),
            onLobby: () => void client.dismissResult(),
          };
        };
        const board = () => {
          const { connection, snapshot, resyncing } = current().board;
          return connection === "replaced" || connection === "rejected" || resyncing
            ? null
            : snapshot;
        };
        return (
          <Show
            when={current().finished}
            fallback={
              <Show
                when={board()}
                fallback={
                  <Show
                    when={rematch()}
                    fallback={
                      <>
                        <Show when={current().ended}>
                          {(message) => <p role="status">{message()}</p>}
                        </Show>
                        <Lobby
                          session={current().session}
                          passkeysAvailable={passkeysAvailable()}
                          guestBeta={guestBeta}
                          turnstileSiteKey={import.meta.env.VITE_TURNSTILE_SITE_KEY}
                          keySlots={current().keySlots}
                          room={current().room}
                          invitation={current().invitation}
                          preview={current().preview}
                          connected={connected()}
                          busy={current().busy}
                          error={current().error}
                          statistics={current().statistics}
                          onCommand={(command, turnstileToken) =>
                            void client.run(command, turnstileToken)
                          }
                          onOpenStatistics={() => void client.openStatistics()}
                          onCloseStatistics={() => client.closeStatistics()}
                        />
                      </>
                    }
                  >
                    {(controls) => (
                      <main class="match-result">
                        <h1>対戦終了</h1>
                        <p>結果の閲覧期限が過ぎました。</p>
                        <Rematch {...controls()} />
                      </main>
                    )}
                  </Show>
                }
              >
                {(snapshot) => (
                  <div class="app-table">
                    <Show when={!connected() || current().board.recoverable}>
                      <div class="app-reconnect" role="status">
                        {current().error || "卓の状態を確認しています。"}
                        <button
                          type="button"
                          disabled={current().busy}
                          onClick={() => void client.run({ type: "refresh" })}
                        >
                          接続を更新
                        </button>
                      </div>
                    </Show>
                    <SurrenderBoard
                      snapshot={snapshot()}
                      connected={connected()}
                      generation={current().board.generation}
                      onConfirm={(input) => client.confirm(input)}
                      onSurrender={(input) => client.surrender(input)}
                    />
                  </div>
                )}
              </Show>
            }
          >
            {(finished) => (
              <Result
                finished={finished()}
                busy={current().busy}
                error={current().error}
                onRefresh={() => void client.run({ type: "refresh" })}
                onLobby={() => void client.dismissResult()}
                rematch={rematch()}
                deletion={deletion()}
              />
            )}
          </Show>
        );
      }}
    </Show>
  );
}
