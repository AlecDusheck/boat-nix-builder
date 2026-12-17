// workers can't compile wasm at runtime: hand ssh2 the module compiled at deploy
import poly1305 from "./poly1305.wasm";

const instantiate = WebAssembly.instantiate;
Object.defineProperty(WebAssembly, "instantiate", {
  value: (_: BufferSource, imports?: WebAssembly.Imports) =>
    instantiate(poly1305, imports).then((instance) => ({ module: poly1305, instance })),
});
