declare module "*.wasm" {
  const compiled: WebAssembly.Module;
  export default compiled;
}

declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./entry.ts") & {
      BetaTable: typeof import("./table/room.ts").GameTable;
    };
    durableNamespaces: "GameTable" | "BetaTable";
  }
}
