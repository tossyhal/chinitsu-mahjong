import { Show } from "solid-js";

export function AccountDeletionForm(props: {
  nickname: string;
  registered: boolean;
  passkeysAvailable: boolean;
  disabled: boolean;
  pending?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <section class="lobby-section" aria-labelledby="account-deletion-heading">
      <h2 id="account-deletion-heading">
        {props.pending ? "アカウントの削除を申請" : "アカウントを削除"}
      </h2>
      <div class="lobby-confirm" role="group" aria-label="操作の確認">
        <p>
          <strong>{props.nickname}</strong>
          {props.pending ? " のアカウントの削除を申請します。" : " のアカウントを削除します。"}
        </p>
        <Show
          when={props.pending}
          fallback={
            <p>
              本人の戦績と登録情報、セッションは削除され、アプリから復元できません。相手の集計は残ります。
            </p>
          }
        >
          <p>
            申請を受け付けるとゲーム側のパスキー登録とセッションを削除し、ログインできなくなります。戦績の反映後に本人のアカウントと戦績を削除します。アプリからは復元できません。相手の集計は残ります。
          </p>
        </Show>
        <p>
          {props.pending
            ? "端末の設定や端末・同期先に保存されたパスキーは削除されません。"
            : "端末の設定や保存済みのパスキーは削除されません。"}
        </p>
        <p>
          アプリから削除しても、事業者のバックアップにはデータが残る場合があります。Cloudflareの無料プランで復元できる期間は、アカウント用のデータベースで7日、卓の保存データで30日です。
        </p>
        <Show when={props.registered} fallback={<p>ゲストの削除にパスキーは不要です。</p>}>
          <p>
            {props.pending
              ? "登録済みのため、申請には既存のパスキーによる本人確認が必要です（再認証）。"
              : "登録済みのため、削除には既存のパスキーによる本人確認が必要です。"}
          </p>
          <Show when={!props.passkeysAvailable}>
            <p>このブラウザではパスキーによる本人確認ができません。</p>
          </Show>
        </Show>
        <div class="lobby-actions">
          <button type="button" disabled={props.disabled} onClick={props.onCancel}>
            取消
          </button>
          <button
            type="button"
            disabled={props.disabled || (props.registered && !props.passkeysAvailable)}
            onClick={props.onConfirm}
          >
            {props.pending ? "削除を申請する" : "削除を確定"}
          </button>
        </div>
      </div>
    </section>
  );
}
