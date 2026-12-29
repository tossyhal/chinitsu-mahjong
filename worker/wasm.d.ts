declare module "*.wasm" {
  const compiled: WebAssembly.Module;
  export default compiled;
}

declare namespace Cloudflare {
  interface GlobalProps {
    mainModule: typeof import("./entry.ts");
    durableNamespaces: "GameTable";
  }
}
