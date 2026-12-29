import { bindings, defineConfig, exports, triggers } from "cf/config";

const localDB = "00000000-0000-4000-8000-000000000001";
const { CHINITSU_TRIAL: trial, CHINITSU_BETA: beta, GUEST_RETENTION: retention } = process.env;
const local = trial === undefined && beta === undefined;

function validDB(id: string | undefined): id is string {
  return !!id && id !== localDB && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
}

function access() {
  const { TEAM_DOMAIN, POLICY_AUD } = process.env;
  if (
    !TEAM_DOMAIN ||
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(TEAM_DOMAIN) ||
    !POLICY_AUD ||
    !/^[a-f0-9]{64}$/.test(POLICY_AUD)
  )
    throw Error("Invalid Access configuration");
  return { TEAM_DOMAIN: bindings.text(TEAM_DOMAIN), POLICY_AUD: bindings.text(POLICY_AUD) };
}

function guards() {
  if (!/^0x[A-Za-z0-9_-]{20,64}$/.test(process.env.VITE_TURNSTILE_SITE_KEY ?? ""))
    throw Error("Invalid Turnstile configuration");
  return {
    TURNSTILE_SECRET: bindings.secret(),
    USAGE_SQL: bindings.analyticsSql(),
    API_LIMIT: bindings.rateLimit({ namespace: "381951", simple: { limit: 180, period: 60 } }),
    GUEST_LIMIT: bindings.rateLimit({ namespace: "381952", simple: { limit: 5, period: 60 } }),
  };
}

if (retention !== undefined && (beta === undefined || retention !== "beta-30d"))
  throw Error("Invalid guest retention configuration");

function remoteBindings() {
  const { TRIAL_DB_ID, BETA_DB_ID, TRIAL_HOST } = process.env;
  if (
    !validDB(TRIAL_DB_ID) ||
    !TRIAL_HOST ||
    !/^chinitsu-mahjong-trial\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/.test(TRIAL_HOST)
  )
    throw Error("Invalid trial configuration");
  const shared = { ASSETS: bindings.assets(), TRIAL_HOST: bindings.text(TRIAL_HOST) };
  if (beta !== undefined) {
    if (
      trial !== undefined ||
      (beta !== "restricted" && beta !== "public") ||
      !validDB(BETA_DB_ID) ||
      BETA_DB_ID === TRIAL_DB_ID
    )
      throw Error("Invalid beta configuration");
    return {
      ...shared,
      ...guards(),
      DB: bindings.d1({ id: BETA_DB_ID }),
      CHINITSU_BETA: bindings.text(beta),
      ...(beta === "restricted" && access()),
      ...(retention && { GUEST_RETENTION: bindings.text(retention) }),
    };
  }
  if (trial !== "closed" && trial !== "players" && trial !== "guarded")
    throw Error("Invalid trial configuration");
  return {
    ...shared,
    ...access(),
    DB: bindings.d1({ id: TRIAL_DB_ID }),
    CHINITSU_TRIAL: bindings.text(trial),
    ...(trial === "guarded" && guards()),
  };
}

export default defineConfig({
  worker: {
    exports: {
      GameTable: exports.durableObject({ storage: "sqlite" }),
      ...(!local && { BetaTable: exports.durableObject({ storage: "sqlite" }) }),
    },
    compatibilityDate: "2026-12-28",
    previewUrls: false,
    ...(local
      ? {
          name: "chinitsu-mahjong",
          entrypoint: "./worker/entry.ts",
          workersDev: false,
          env: { DB: bindings.d1({ id: localDB }) },
          assets: { runWorkerFirst: ["/api/*"] },
        }
      : {
          name: "chinitsu-mahjong-trial",
          entrypoint: beta ? "./worker/beta.ts" : "./worker/trial.ts",
          workersDev: true,
          env: remoteBindings(),
          assets: { runWorkerFirst: true },
          observability: { enabled: false },
          triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
        }),
  },
});
