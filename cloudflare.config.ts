import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "chinitsu-mahjong",
    entrypoint: "./worker/entry.ts",
    exports: { GameTable: exports.durableObject({ storage: "sqlite" }) },
    compatibilityDate: "2026-12-28",
    // ローカル専用。cf d1 migrations apply --local と同じ識別子を使う。
    env: { DB: bindings.d1({ id: "00000000-0000-4000-8000-000000000001" }) },
    assets: {
      runWorkerFirst: ["/api/*"],
    },
  },
});
