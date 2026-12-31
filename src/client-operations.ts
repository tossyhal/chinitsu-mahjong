import { object, post, readSession } from "./client-session";
import type { LobbyCommand, RoomPreview, RoomView } from "./lobby/protocol";
import { passkeysAvailable, usePasskey } from "./passkeys";
import type { FinishedMatch } from "./result/protocol";

type AccountState = Readonly<{
  session: Readonly<ReturnType<typeof readSession>> | null;
  room: Readonly<RoomView> | null;
  preview: Readonly<RoomPreview> | null;
  finished: Readonly<FinishedMatch> | null;
  keySlots: readonly number[] | null;
  error: string;
}>;
type AccountChange = Partial<{
  session: ReturnType<typeof readSession> | null;
  keySlots: readonly number[] | null;
  ended: string | null;
  error: string;
}>;
type KeyCommand = Extract<
  LobbyCommand,
  { type: "listPasskeys" | "closePasskeys" | "addPasskey" | "removePasskey" }
>;
type AccountCommand =
  | KeyCommand
  | Extract<LobbyCommand, { type: "registerPasskey" | "loginPasskey" | "deleteAccount" }>
  | { type: "requestDeletion" };
type AccountCapabilities = {
  current(): AccountState;
  closeStatistics(): void;
  begin(type: AccountCommand["type"]): AbortSignal;
  end(signal: AbortSignal): void;
  update(change: AccountChange): void;
  reset(change: AccountChange): void;
  refresh(): Promise<void>;
};

export function rotatedSession(session: ReturnType<typeof readSession>, previous: string | null) {
  if (!session.registered || session.sessionId === previous) throw new Error();
  return session;
}

export function passkeySlots(slots: unknown): number[] {
  if (
    !Array.isArray(slots) ||
    !slots.length ||
    slots.length > 8 ||
    new Set(slots).size !== slots.length ||
    !slots.every((n) => Number.isSafeInteger(n) && n > 0)
  )
    throw new Error();
  return slots;
}

export function deletionOutcome(result: Record<string, unknown>, pending: boolean) {
  if ((pending ? result.pending : result.deleted) !== true) throw new Error();
  return pending
    ? "削除の申請を受け付けました。戦績の反映後にアカウントを削除します。"
    : "アカウントを削除しました。";
}

export function createAccountCommands({
  current,
  closeStatistics,
  begin,
  end,
  update,
  reset,
  refresh,
}: AccountCapabilities) {
  async function authenticate(type: "registerPasskey" | "loginPasskey") {
    const { session } = current();
    const register = type === "registerPasskey";
    if (
      current().room ||
      current().preview ||
      current().finished ||
      !passkeysAvailable() ||
      (register && (!session || session.registered))
    )
      return;
    closeStatistics();
    const signal = begin(type);
    const start = {
      type: register ? "register" : "login",
      sessionId: session?.sessionId ?? null,
    } as const;
    let submitted = false;
    try {
      const options = await post("/api/passkey", start, signal, "no-store");
      signal.throwIfAborted();
      const proof = await usePasskey(start.type, options, signal);
      submitted = true;
      const next = readSession(
        await post("/api/passkey", { ...start, ...proof }, signal, "no-store"),
      );
      signal.throwIfAborted();
      update({ session: rotatedSession(next, start.sessionId), ended: null });
    } catch (error) {
      if (signal.aborted) return;
      const status = error instanceof Response ? error.status : 0;
      const uncertain = submitted && (!status || status >= 500);
      if (status === 401) {
        reset({ session: null, error: "セッションが変わりました。更新してください。" });
        return;
      }
      if (uncertain && session) {
        // 確定後に応答だけを失った場合、失効したセッションで操作を続けない。
        try {
          const current = readSession(
            await post("/api/session", { type: "resume" }, signal, "no-store"),
          );
          if (current.sessionId === start.sessionId) {
            update({ error: "パスキーの手続きが完了しませんでした。もう一度お試しください。" });
            return;
          }
        } catch {
          if (signal.aborted) return;
        }
        reset({
          session: null,
          error: "結果を確認できませんでした。更新し、必要ならパスキーでログインしてください。",
        });
        return;
      }
      if (!uncertain) {
        if (status === 429) update({ error: "少し待ってからもう一度お試しください。" });
        else if (register && submitted && (status === 400 || status === 409))
          update({
            error:
              "登録できませんでした。端末に保存されたパスキーは使えない場合があります。登録状況を確認してください。",
          });
        else if (status === 409)
          update({ error: "着席中、または状態が変わったため手続きできません。更新してください。" });
        else update({ error: "パスキーの手続きを完了できませんでした。" });
        return;
      }
    } finally {
      end(signal);
    }
    // 未ログイン時の応答消失でも、招待は残して初期表示をやり直す。認証自体は再送しない。
    await refresh();
    if (!current().session && !current().error)
      update({ error: "ログインを確認できません。もう一度お試しください。" });
  }

  async function manageKeys(command: KeyCommand) {
    const { session, keySlots } = current();
    if (
      !session?.registered ||
      !passkeysAvailable() ||
      current().room ||
      current().preview ||
      current().finished
    )
      return;
    if (
      command.type === "removePasskey" &&
      (!keySlots?.includes(command.slot) || keySlots.length < 2)
    )
      return;
    if (command.type === "addPasskey" && (!keySlots || keySlots.length >= 8)) return;
    closeStatistics();
    let sessionId = session.sessionId;
    let submitted = false;
    const signal = begin(command.type);
    const send = async (body: object) => {
      const data = await post("/api/passkey", body, signal, "no-store");
      signal.throwIfAborted();
      return data;
    };
    const rotate = (data: unknown) => {
      if (!object(data)) throw new Error();
      const next = rotatedSession(readSession(data), sessionId);
      sessionId = next.sessionId;
      submitted = false;
      update({ session: next });
    };
    try {
      if (command.type === "addPasskey" || command.type === "removePasskey") {
        const start =
          command.type === "removePasskey"
            ? { type: "remove", sessionId, slot: command.slot }
            : { type: "add", sessionId };
        const proof = await usePasskey("login", await send(start), signal);
        submitted = true;
        const verified = await send({ ...start, ...proof });
        if (command.type === "addPasskey") {
          rotate(verified.session);
          if (!object(verified.options)) throw new Error();
          const addition = await usePasskey("register", verified.options, signal);
          submitted = true;
          rotate(await send({ type: "finishAdd", sessionId, ...addition }));
        } else rotate(verified);
        update({ keySlots: null });
      }
      const { slots } = await send({ type: "list", sessionId });
      update({ keySlots: passkeySlots(slots) });
    } catch (cause) {
      if (signal.aborted) return;
      const status = cause instanceof Response ? cause.status : 0;
      if (status === 401 || (submitted && (!status || status >= 500))) {
        reset({
          session: null,
          error: "現在の登録状況を確認できません。更新し、必要ならパスキーでログインしてください。",
        });
      } else if (status === 409)
        update({ keySlots: null, error: "状態が変わりました。更新して確認してください。" });
      else if (status === 429) update({ error: "少し待ってからもう一度お試しください。" });
      else if (command.type === "listPasskeys" || !current().keySlots)
        update({ error: "パスキーの一覧を取得できません。もう一度一覧を開いてください。" });
      else update({ error: "パスキーを変更できませんでした。登録状況を確認してください。" });
    } finally {
      end(signal);
    }
  }

  async function deleteAccount(type: "deleteAccount" | "requestDeletion") {
    const { session, room, preview, finished, keySlots } = current();
    if (!session || preview || keySlots || (session.registered && !passkeysAvailable())) return;
    const pending = type === "requestDeletion";
    if (pending ? !room || finished?.status !== "pending" : room || finished) return;
    closeStatistics();
    const start = pending
      ? { roomId: room?.roomId, sessionId: session.sessionId }
      : { type, sessionId: session.sessionId };
    const signal = begin(type);
    let submitted = false;
    try {
      const path = pending ? "/api/deletion" : session.registered ? "/api/passkey" : "/api/session";
      let confirmation: object = { confirmed: true };
      if (session.registered) {
        const options = await post(path, start, signal, "no-store");
        signal.throwIfAborted();
        confirmation = await usePasskey("login", options, signal);
      }
      signal.throwIfAborted();
      submitted = true;
      const result = await post(path, { ...start, ...confirmation }, signal, "no-store");
      signal.throwIfAborted();
      reset({ session: null, error: "", ended: deletionOutcome(result, pending) });
    } catch (cause) {
      if (signal.aborted) return;
      const status = cause instanceof Response ? cause.status : 0;
      if (status === 401 || (submitted && (!status || status >= 500)))
        reset({ session: null, error: "削除結果を確認できません。画面を更新してください。" });
      else if (status === 409)
        update({
          error: pending
            ? "状況を更新してください。戦績に反映済みの場合はロビーの設定から削除できます。"
            : "着席中か、状態が変わったため削除できません。画面を更新してください。",
        });
      else if (status === 429) update({ error: "少し待ってからもう一度お試しください。" });
      else update({ error: "アカウントの削除を完了できませんでした。" });
    } finally {
      end(signal);
    }
  }

  return { authenticate, manageKeys, deleteAccount };
}
