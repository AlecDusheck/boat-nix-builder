import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // as in the worker build: ssh2's optional native modules
  resolve: {
    alias: [{ find: /^cpu-features$|^.*\.node$/, replacement: new URL("src/empty.js", import.meta.url).pathname }],
  },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: { bindings: { BOAT_API_KEY: "test", AUTHORIZED_KEYS: "", START: "systemctl restart systemd-binfmt" } },
    }),
  ],
});
