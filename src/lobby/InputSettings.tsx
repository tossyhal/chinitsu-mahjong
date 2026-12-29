import { createSignal } from "solid-js";
import {
  inputSettingsLoadIssue,
  loadInputSettings,
  saveInputSettings,
  type InputSettings as Settings,
} from "../input-settings";

export function createInputSettingsEditor() {
  const [draft, setDraft] = createSignal(loadInputSettings());
  const issue = inputSettingsLoadIssue();
  const [status, setStatus] = createSignal(
    issue === "invalid"
      ? "保存された操作設定を読み込めないため、既定の設定を使います。"
      : issue === "unavailable"
        ? "操作設定を読み込めないため、既定の設定を使います。ブラウザの保存設定を確認してください。"
        : "",
  );

  function edit(change: Partial<Settings>) {
    setDraft((current) => ({ ...current, ...change }));
    setStatus("変更はまだ保存されていません。");
  }

  function save() {
    if (saveInputSettings(draft())) {
      setStatus("操作設定を保存しました。このタブの次の対局から反映されます。");
    } else {
      setStatus(
        "操作設定を保存できませんでした。ブラウザの保存設定を確認して、もう一度お試しください。現在の操作方法は変わりません。",
      );
    }
  }

  return { draft, status, edit, save };
}

export function InputSettings() {
  const editor = createInputSettingsEditor();
  return (
    <details class="input-settings">
      <summary>操作設定</summary>
      <p class="lobby-hint">
        このブラウザに保存し、アカウントの削除後も残ります。変更は保存後に反映され、開いている別のタブには再読み込み後に反映されます。
      </p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          editor.save();
        }}
      >
        <div class="input-settings-field">
          <label for="input-declaration">宣言の確定方法</label>
          <select
            id="input-declaration"
            value={editor.draft().declaration}
            onChange={(event) =>
              editor.edit({ declaration: event.currentTarget.value as Settings["declaration"] })
            }
          >
            <option value="dialog" selected={editor.draft().declaration === "dialog"}>
              確認ダイアログ（既定）
            </option>
            <option value="hold" selected={editor.draft().declaration === "hold"}>
              長押し
            </option>
            <option value="double" selected={editor.draft().declaration === "double"}>
              ダブルタップ
            </option>
            <option value="immediate" selected={editor.draft().declaration === "immediate"}>
              即時（確認なし）
            </option>
          </select>
        </div>
        <div class="input-settings-field">
          <label for="input-hold-ms">長押し時間</label>
          <p id="input-hold-hint" class="lobby-hint">
            宣言方法が長押しのときに使います。
          </p>
          <select
            id="input-hold-ms"
            aria-describedby="input-hold-hint"
            value={editor.draft().holdMs}
            onChange={(event) =>
              editor.edit({ holdMs: Number(event.currentTarget.value) as Settings["holdMs"] })
            }
          >
            <option value="300" selected={editor.draft().holdMs === 300}>
              0.3秒
            </option>
            <option value="500" selected={editor.draft().holdMs === 500}>
              0.5秒（既定）
            </option>
            <option value="1000" selected={editor.draft().holdMs === 1000}>
              1秒
            </option>
          </select>
        </div>
        <div class="input-settings-field">
          <label for="input-discard">通常打牌</label>
          <select
            id="input-discard"
            value={editor.draft().discard}
            onChange={(event) =>
              editor.edit({ discard: Number(event.currentTarget.value) as Settings["discard"] })
            }
          >
            <option value="2" selected={editor.draft().discard === 2}>
              同じ牌を2回押す（既定）
            </option>
            <option value="1" selected={editor.draft().discard === 1}>
              牌を1回押す
            </option>
          </select>
        </div>
        <div class="input-settings-field">
          <label for="input-draw">摸牌</label>
          <select
            id="input-draw"
            value={editor.draft().draw}
            onChange={(event) =>
              editor.edit({ draw: Number(event.currentTarget.value) as Settings["draw"] })
            }
          >
            <option value="1" selected={editor.draft().draw === 1}>
              山を1回押す（既定）
            </option>
            <option value="2" selected={editor.draft().draw === 2}>
              山を2回押す
            </option>
          </select>
        </div>
        <button type="submit">操作設定を保存</button>
        <p class="lobby-hint" role="status">
          {editor.status()}
        </p>
      </form>
    </details>
  );
}
