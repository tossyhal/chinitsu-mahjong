export type InputSettings = {
  declaration: "dialog" | "hold" | "double" | "immediate";
  holdMs: 300 | 500 | 1000;
  discard: 1 | 2;
  draw: 1 | 2;
};

type LoadIssue = "invalid" | "unavailable" | null;

type Snapshot = { settings: InputSettings; issue: LoadIssue };

const storageKey = "chinitsu.input-settings";
export const defaultInputSettings: Readonly<InputSettings> = {
  declaration: "dialog",
  holdMs: 500,
  discard: 2,
  draw: 1,
};
// 対局に直接復帰した場合も、別のタブの変更を操作中に反映しない。
let snapshot: Snapshot | undefined = typeof window === "undefined" ? undefined : initialSnapshot();

function validSettings(value: unknown): value is InputSettings {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  return (
    Object.keys(settings).length === 4 &&
    Object.hasOwn(settings, "declaration") &&
    Object.hasOwn(settings, "holdMs") &&
    Object.hasOwn(settings, "discard") &&
    Object.hasOwn(settings, "draw") &&
    (settings.declaration === "dialog" ||
      settings.declaration === "hold" ||
      settings.declaration === "double" ||
      settings.declaration === "immediate") &&
    (settings.holdMs === 300 || settings.holdMs === 500 || settings.holdMs === 1000) &&
    (settings.discard === 1 || settings.discard === 2) &&
    (settings.draw === 1 || settings.draw === 2)
  );
}

function initialSnapshot(): Snapshot {
  let stored: string | null;
  try {
    stored = globalThis.localStorage.getItem(storageKey);
  } catch {
    return { settings: defaultInputSettings, issue: "unavailable" };
  }
  if (stored === null) return { settings: defaultInputSettings, issue: null };
  try {
    const parsed: unknown = JSON.parse(stored);
    if (validSettings(parsed)) return { settings: parsed, issue: null };
  } catch {
    return { settings: defaultInputSettings, issue: "invalid" };
  }
  return { settings: defaultInputSettings, issue: "invalid" };
}

export function loadInputSettings(): InputSettings {
  snapshot ??= initialSnapshot();
  return { ...snapshot.settings };
}

export function inputSettingsLoadIssue(): LoadIssue {
  snapshot ??= initialSnapshot();
  return snapshot.issue;
}

export function saveInputSettings(settings: InputSettings): boolean {
  if (!validSettings(settings)) return false;
  const saved = { ...settings };
  try {
    globalThis.localStorage.setItem(storageKey, JSON.stringify(saved));
  } catch {
    return false;
  }
  snapshot = { settings: saved, issue: null };
  return true;
}
