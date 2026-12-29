import { bindings, defineConfig, exports, triggers } from "cf/config";

const localDB = "00000000-0000-4000-8000-000000000001";
const trial = process.env.CHINITSU_TRIAL;

function trialBindings(mode: string) {
  const { TRIAL_DB_ID, TRIAL_HOST, TEAM_DOMAIN, POLICY_AUD } = process.env;
  if (
    (mode !== "closed" && mode !== "players" && mode !== "guarded") ||
    (mode === "guarded" &&
      !/^0x[A-Za-z0-9_-]{20,64}$/.test(process.env.VITE_TURNSTILE_SITE_KEY ?? "")) ||
    !TRIAL_DB_ID ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(TRIAL_DB_ID) ||
    TRIAL_DB_ID === localDB ||
    !TRIAL_HOST ||
    !/^chinitsu-mahjong-trial\.[a-z0-9-]+\.workers\.dev$/.test(TRIAL_HOST) ||
    !TEAM_DOMAIN ||
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(TEAM_DOMAIN) ||
    !POLICY_AUD ||
    !/^[a-f0-9]{64}$/.test(POLICY_AUD)
  )
    throw Error("Invalid trial configuration");
  return {
    DB: bindings.d1({ id: TRIAL_DB_ID }),
    ASSETS: bindings.assets(),
    CHINITSU_TRIAL: bindings.text(mode),
    TRIAL_HOST: bindings.text(TRIAL_HOST),
    TEAM_DOMAIN: bindings.text(TEAM_DOMAIN),
    POLICY_AUD: bindings.text(POLICY_AUD),
    ...(mode === "guarded" && {
      TURNSTILE_SECRET: bindings.secret(),
      USAGE_SQL: bindings.analyticsSql(),
      API_LIMIT: bindings.rateLimit({ namespace: "381951", simple: { limit: 180, period: 60 } }),
      GUEST_LIMIT: bindings.rateLimit({ namespace: "381952", simple: { limit: 5, period: 60 } }),
    }),
  };
}

export default defineConfig({
  worker: {
    exports: { GameTable: exports.durableObject({ storage: "sqlite" }) },
    compatibilityDate: "2026-12-28",
    previewUrls: false,
    ...(trial === undefined
      ? {
          name: "chinitsu-mahjong",
          entrypoint: "./worker/entry.ts",
          workersDev: false,
          env: { DB: bindings.d1({ id: localDB }) },
          assets: { runWorkerFirst: ["/api/*"] },
        }
      : {
          name: "chinitsu-mahjong-trial",
          entrypoint: "./worker/trial.ts",
          workersDev: true,
          env: trialBindings(trial),
          assets: { runWorkerFirst: true },
          observability: { enabled: false },
          triggers: [triggers.scheduled({ schedule: "*/5 * * * *" })],
        }),
  },
});
