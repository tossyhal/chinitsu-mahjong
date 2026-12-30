import { For, Match, Show, Switch } from "solid-js";
import type { ManagedPasskeyConfirmation } from "./interaction";

export function RenameForm(props: {
  nickname: string;
  invalid: boolean;
  disabled: boolean;
  onEdit: (nickname: string) => void;
  onSave: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="rename-heading">
      <h2 id="rename-heading">名前を変更</h2>
      <form
        novalidate
        onSubmit={(event) => {
          event.preventDefault();
          props.onSave();
        }}
      >
        <label for="lobby-rename">ニックネーム</label>
        <p id="lobby-rename-hint" class="lobby-hint">
          1〜12文字。ほかの人と同じ名前も使えます。
        </p>
        <input
          id="lobby-rename"
          autocomplete="nickname"
          value={props.nickname}
          aria-invalid={props.invalid}
          aria-describedby="lobby-rename-hint lobby-rename-error"
          disabled={props.disabled}
          onInput={(event) => props.onEdit(event.currentTarget.value)}
        />
        <p id="lobby-rename-error" class="lobby-error" aria-live="polite">
          {props.invalid ? "表示できる文字を1〜12文字で入力してください。" : ""}
        </p>
        <div class="lobby-actions">
          <button type="button" disabled={props.disabled} onClick={props.onCancel}>
            取消
          </button>
          <button type="submit" disabled={props.disabled}>
            保存
          </button>
        </div>
      </form>
    </section>
  );
}

export function PasskeyConfirmationForm(props: {
  type: "registerPasskey" | "loginPasskey";
  registered: boolean;
  disabled: boolean;
  onRegisterInstead: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="passkey-heading">
      <h2 id="passkey-heading">
        {props.type === "registerPasskey" ? "パスキーを登録" : "アカウントの切り替え"}
      </h2>
      <div class="lobby-confirm" role="group" aria-label="操作の確認">
        <Switch>
          <Match when={props.type === "registerPasskey"}>
            <p>
              すべてのパスキーを失うとログインや再認証ができません。予備のパスキーも登録しておいてください。
            </p>
          </Match>
          <Match when={props.type === "loginPasskey"}>
            <p>現在のアカウントの戦績は移動・統合されません。</p>
            <Show when={!props.registered}>
              <p>パスキー未登録のゲストには戻れなくなる場合があります。</p>
            </Show>
          </Match>
        </Switch>
        <div class="lobby-actions">
          <button type="button" disabled={props.disabled} onClick={props.onCancel}>
            取消
          </button>
          <Show when={props.type === "loginPasskey" && !props.registered}>
            <button type="button" disabled={props.disabled} onClick={props.onRegisterInstead}>
              今のゲストに登録して残す
            </button>
          </Show>
          <button type="button" disabled={props.disabled} onClick={props.onConfirm}>
            {props.type === "registerPasskey" ? "登録を確定" : "了承して切り替える"}
          </button>
        </div>
      </div>
    </section>
  );
}

export function PasskeyManagementPanel(props: {
  slots: readonly number[];
  confirmation: ManagedPasskeyConfirmation | null;
  disabled: boolean;
  onAdd: () => void;
  onRemove: (slot: number) => void;
  onConfirm: (key: object) => void;
  onCancel: (key: object) => void;
  onClose: () => void;
}) {
  const blocked = () => props.disabled || props.confirmation !== null;
  return (
    <section class="lobby-section" aria-labelledby="passkey-management-heading">
      <h2 id="passkey-management-heading">パスキーの管理</h2>
      <p>登録済み {props.slots.length}本（最大8本）</p>
      <Show when={props.slots.length > 0} fallback={<p>登録済みのパスキーがありません。</p>}>
        <ul class="lobby-players" aria-label="登録済みのパスキー">
          <For each={props.slots}>
            {(slot) => (
              <li>
                <span>登録番号 {slot}</span>
                <button
                  type="button"
                  disabled={blocked() || props.slots.length <= 1}
                  onClick={() => props.onRemove(slot)}
                >
                  登録番号{slot}を削除
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <p class="lobby-hint">最後の1本は削除できません。</p>
      <div class="lobby-actions">
        <button
          type="button"
          disabled={blocked() || props.slots.length < 1 || props.slots.length >= 8}
          onClick={props.onAdd}
        >
          予備のパスキーを追加
        </button>
        <button type="button" disabled={blocked()} onClick={props.onClose}>
          閉じる
        </button>
      </div>
      <Show when={props.confirmation} keyed>
        {(confirmation) => (
          <div class="lobby-confirm" role="group" aria-label="操作の確認">
            <Show
              when={confirmation.type === "removePasskey"}
              fallback={<p>既存のパスキーで再認証してから、予備のパスキーを登録します。</p>}
            >
              <p>
                登録番号 {confirmation.type === "removePasskey" ? confirmation.slot : ""}
                をサービスから削除します。端末のパスキーは削除されません。
              </p>
              <p>残すパスキーのうち1本で再認証します。</p>
            </Show>
            <div class="lobby-actions">
              <button
                type="button"
                disabled={props.disabled}
                onClick={() => props.onCancel(confirmation.key)}
              >
                取消
              </button>
              <button
                type="button"
                disabled={props.disabled}
                onClick={() => props.onConfirm(confirmation.key)}
              >
                {confirmation.type === "addPasskey" ? "追加を確定" : "削除を確定"}
              </button>
            </div>
          </div>
        )}
      </Show>
    </section>
  );
}
