// extract ssh2's embedded poly1305 wasm
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const js = readFileSync(createRequire(import.meta.url).resolve("ssh2/lib/protocol/crypto/poly1305.js"), "utf8");
writeFileSync(new URL("src/poly1305.wasm", import.meta.url), Buffer.from(/base64,([\w+/=]+)/.exec(js)[1], "base64"));
