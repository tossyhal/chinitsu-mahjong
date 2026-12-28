import { defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "chinitsu-mahjong",
    entrypoint: "./worker/index.ts",
    compatibilityDate: "2026-12-28",
    assets: {
      runWorkerFirst: ["/api/*"],
    },
  },
});
