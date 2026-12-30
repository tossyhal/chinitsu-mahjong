import { createRoundEngine } from "../../engine-wasm/src/bridge.ts";

type RoundEngine = ReturnType<typeof createRoundEngine>;

export function createTableEngine(
  module: WebAssembly.Module,
): Pick<RoundEngine, "run" | "finalize"> {
  let engine: RoundEngine | null = createRoundEngine(module);

  function call<T>(run: (engine: RoundEngine) => T): T {
    engine ??= createRoundEngine(module);
    try {
      return run(engine);
    } catch (error) {
      engine = null;
      throw error;
    }
  }

  return {
    run: (request) => call((current) => current.run(request)),
    finalize: (points, deposits) => call((current) => current.finalize(points, deposits)),
  };
}
