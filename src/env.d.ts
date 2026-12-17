import type { Duplex } from "node:stream";

// bindings wrangler types can't know are optional
declare global {
  interface Env {
    CACHE?: R2Bucket;
    CACHE_KEY?: string;
    BUILDER_ENV?: string;
  }
}

// ssh2 serves any duplex stream
declare module "ssh2" {
  interface Server {
    injectSocket(socket: Duplex): void;
  }
}
