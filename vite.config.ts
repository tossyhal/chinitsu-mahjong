import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

const beta = process.env.CHINITSU_BETA;

export default defineConfig({
  define: { __CHINITSU_BETA__: JSON.stringify(beta === "restricted" || beta === "public") },
  plugins: [solid(), cloudflare()],
});
