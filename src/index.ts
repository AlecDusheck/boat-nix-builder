// ssh-ng over websocket: each connection gets a boat.dev sandbox; builds share an optional binary cache.
import { connect } from "cloudflare:sockets";
import { DurableObject } from "cloudflare:workers";
import { Duplex } from "node:stream";
import "./poly1305";
import { generateKeys, type Keys, parseKey, publicKey } from "./keys";
import setupScript from "./setup.sh";
import ssh2, { type ServerChannel } from "ssh2";

// starting: a lease is bringing it up. free, busy: running. stopping, stopped: disk kept for resume.
type Sandbox = {
  readonly id: string;
  readonly since: number; // entered state
  readonly readyAt?: number; // set up; its later snapshots hold the setup
} & (
  | { readonly state: "starting" | "stopping" | "stopped" }
  | { readonly state: "free" | "busy"; readonly endpoint: string; readonly hostKey: string }
);
type State = Sandbox["state"];
type Running = Extract<Sandbox, { state: "free" | "busy" }>;
// Omit on each variant: Omit on a union merges them
type Unstamped<T> = T extends unknown ? Omit<T, "since"> : never;

interface Created {
  sandbox: { id: string };
}

interface Output {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

// boat's view of a sandbox
interface Remote {
  state: string;
  setupStatus?: string;
  snapshotCompletedAt?: string;
  error?: string;
  setupError?: string;
}

const TICK_MS = 10 * 60_000; // alarm period; a sandbox free this long stops
const TTL_SECONDS = 3600; // boat stops a sandbox the alarm stops renewing
const READY_MS = 20 * 60_000; // longest setup
const API_MS = 60_000;
const UPLOADED = "[ ! -e /etc/nix/uncached ] || { echo 'an upload to the cache failed' >&2; exit 1; }";
// as root: forks restore the daemon socket unusable
const DAEMON = "sudo sh -c 'set -a; . /etc/nix/builder.env; exec /nix/var/nix/profiles/default/bin/nix-daemon --stdio'";

async function boat<T>(env: Env, method: string, path: string, body?: object): Promise<T> {
  const res = await fetch(`https://boat.dev/api/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${env.BOAT_API_KEY}`, "content-type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(API_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`boat ${method} ${path}: ${res.status} ${text}`);
  return text && JSON.parse(text);
}

export class Pool extends DurableObject<Env> {
  sandboxes = new Map<string, Sandbox>();
  #keys: Promise<Keys>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#keys = ctx.blockConcurrencyWhile(async () => {
      this.sandboxes = (await ctx.storage.get("sandboxes")) ?? this.sandboxes;
      let keys = await ctx.storage.get<Keys>("keys");
      if (!keys) await ctx.storage.put("keys", (keys = await generateKeys()));
      // sign with an existing key instead, e.g. the one a cache's paths are already signed with
      return env.CACHE_KEY ? { ...keys, cacheKey: env.CACHE_KEY.trim() } : keys;
    });
  }

  keys() {
    return this.#keys;
  }

  // records a state change; the map changes before any await
  put<C extends Unstamped<Sandbox>>(sb: C): Promise<C & { since: number }>;
  async put(sb: Unstamped<Sandbox>): Promise<Sandbox> {
    const next = { ...sb, since: Date.now() };
    this.sandboxes.set(sb.id, next);
    await this.ctx.storage.put("sandboxes", this.sandboxes);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
    return next;
  }

  // forgets a broken sandbox and deletes it
  async fail(id: string, cause: unknown) {
    console.error(`sandbox ${id}:`, cause);
    this.sandboxes.delete(id);
    await this.ctx.storage.put("sandboxes", this.sandboxes);
    await boat(this.env, "DELETE", `/sandboxes/${id}`).catch((e) => console.error(`sandbox ${id}: delete:`, e));
  }

  // the newest free sandbox, else a stopped one resumed, else a new one
  async lease(cache?: string): Promise<Running> {
    const newest = <S extends State>(state: S) =>
      [...this.sandboxes.values()]
        .filter((sb): sb is Sandbox & { state: S } => sb.state === state)
        .sort((a, b) => b.since - a.since)
        .at(0);
    const free = newest("free");
    if (free) return this.put({ ...free, state: "busy" });
    const stopped = newest("stopped");
    if (!stopped) return this.create(cache);
    await this.put({ ...stopped, state: "starting" });
    try {
      await this.resume(stopped.id);
      return await this.up(stopped);
    } catch (e) {
      await this.fail(stopped.id, e);
      return this.lease(cache);
    }
  }

  async release(id: string) {
    if (this.sandboxes.get(id)?.state !== "busy") return;
    // a sandbox that failed to upload holds paths the cache lacks
    const uploaded = await this.run(id, UPLOADED).then(
      () => true,
      (e) => this.fail(id, e).then(() => false),
    );
    const sb = this.sandboxes.get(id);
    if (uploaded && sb?.state === "busy") await this.put({ ...sb, state: "free" });
  }

  remote(id: string) {
    return boat<{ sandbox: Remote }>(this.env, "GET", `/sandboxes/${id}`).then((r) => r.sandbox);
  }

  async resume(id: string) {
    if (["archiving", "archived"].includes((await this.remote(id)).state)) {
      await boat(this.env, "POST", `/sandboxes/${id}/resume`, { ttlSeconds: TTL_SECONDS });
    }
    await this.ready(id, false);
  }

  // forks a running sandbox whose latest snapshot holds its setup, else runs setup.sh; cache is a nix store url
  async create(cache?: string): Promise<Running> {
    let source: string | undefined;
    for (const sb of this.sandboxes.values()) {
      if (source || !sb.readyAt || (sb.state !== "free" && sb.state !== "busy")) continue;
      const { snapshotCompletedAt } = await this.remote(sb.id);
      if (snapshotCompletedAt && Date.parse(snapshotCompletedAt) > sb.readyAt) source = sb.id;
    }
    const body = { name: "boat-nix-builder", type: this.env.TYPE, ttlSeconds: TTL_SECONDS };
    const keys = await this.#keys;
    const { sandbox } = await (source
      ? boat<Created>(this.env, "POST", `/sandboxes/${source}/fork`, body)
      : boat<Created>(this.env, "POST", "/sandboxes", {
          ...body,
          setupScript,
          env: {
            SETUP: this.env.SETUP,
            BUILDER_ENV: this.env.BUILDER_ENV ?? "",
            ...(cache && { CACHE_URL: cache, CACHE_KEY: keys.cacheKey }),
            ...(cache && !this.env.CACHE_URL && { CACHE_TOKEN: keys.cacheToken }),
          },
        }));
    const sb = await this.put({ id: sandbox.id, state: "starting" });
    try {
      await this.ready(sb.id, !source);
      return await this.up(sb);
    } catch (e) {
      await this.fail(sb.id, e);
      throw e;
    }
  }

  async ready(id: string, setup: boolean) {
    for (const end = Date.now() + READY_MS; Date.now() < end; await scheduler.wait(2000)) {
      const s = await this.remote(id);
      if (["error", "cancelled"].includes(s.state) || s.setupStatus === "failed") {
        throw new Error(`${s.state}, setup ${s.setupStatus}: ${s.error ?? s.setupError}`);
      }
      if (["ready", "idle", "running"].includes(s.state) && (!setup || s.setupStatus === "done")) return;
    }
    throw new Error(`not ready in ${READY_MS / 60_000} minutes`);
  }

  // runs shell on a sandbox; boat answers 200 for a failed command too
  async run(id: string, command: string) {
    const out = await boat<Output>(this.env, "POST", `/sandboxes/${id}/commands`, { command });
    if (!out.success) throw new Error(`${command}: exit ${out.exitCode}: ${out.stderr}`);
    return out.stdout;
  }

  // runs START, then authorizes the client key and leases the sandbox
  async up(sb: Sandbox): Promise<Running> {
    if (this.env.START) await this.run(sb.id, this.env.START);
    const { sshEndpoint, hostKey } = await boat<{ sshEndpoint: string; hostKey: string }>(
      this.env,
      "POST",
      `/sandboxes/${sb.id}/sshkey`,
      { key: publicKey((await this.#keys).client) },
    );
    const [, key] = hostKey.split(" ");
    if (!key) throw new Error(`malformed host key: ${hostKey}`);
    return this.put({
      id: sb.id,
      state: "busy",
      endpoint: sshEndpoint,
      hostKey: key,
      readyAt: sb.readyAt ?? Date.now(),
    });
  }

  // renews every running sandbox or stops it; any error fails that sandbox alone
  async alarm() {
    try {
      for (const { id } of [...this.sandboxes.values()]) await this.tick(id).catch((e) => this.fail(id, e));
    } finally {
      if ([...this.sandboxes.values()].some((sb) => sb.state !== "stopped")) {
        await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
      }
    }
  }

  async tick(id: string) {
    const sb = this.sandboxes.get(id);
    if (!sb || sb.state === "stopped") return;
    const age = Date.now() - sb.since;
    if (sb.state === "starting" || sb.state === "stopping") {
      if (age > READY_MS) throw new Error(`${sb.state} for ${Math.round(age / 60_000)} minutes`);
      return;
    }
    if (sb.state === "busy" && age >= TICK_MS) {
      // a busy sandbox without a daemon lost its release
      const stdout = await this.run(id, "pgrep -cf '[n]ix-daemon --stdio' || true");
      const now = this.sandboxes.get(id);
      if (now?.state === "busy" && Number(stdout) === 0) await this.put({ ...now, state: "free" });
    }
    if (sb.state === "free" && age >= TICK_MS) {
      await this.put({ id, state: "stopping", readyAt: sb.readyAt });
      await boat(this.env, "POST", `/sandboxes/${id}/stop`, {});
      await this.put({ id, state: "stopped", readyAt: sb.readyAt });
      return;
    }
    await boat(this.env, "PATCH", `/sandboxes/${id}`, { ttlSeconds: TTL_SECONDS });
  }
}

// a cloudflare:sockets connection as a node stream
function tcp(address: string) {
  const socket = connect(address);
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  const stream = new Duplex({
    read() {
      reader.read().then(
        ({ value, done }) => stream.push(done ? null : Buffer.from(value)),
        (e) => stream.destroy(e),
      );
    },
    write(chunk, _, cb) {
      writer.write(chunk).then(() => cb(), cb);
    },
    final(cb) {
      writer.close().then(() => cb(), cb);
    },
  });
  return stream;
}

// pipes channel to the sandbox's daemon until either side closes
function bridge(channel: ServerChannel, { endpoint, hostKey }: Running, clientKey: string) {
  return new Promise<void>((done, fail) => {
    const ssh = new ssh2.Client();
    ssh.on("error", fail).on("ready", () =>
      ssh.exec(DAEMON, (err, remote) => {
        if (err) return fail(err);
        channel.pipe(remote).pipe(channel);
        remote.stderr.pipe(channel.stderr);
        remote.on("exit", (code: number | null) => code !== null && channel.exit(code));
        const end = () => {
          channel.close();
          ssh.end();
          done();
        };
        channel.on("close", end);
        remote.on("close", end);
      }),
    );
    ssh.connect({
      sock: tcp(endpoint),
      username: "user",
      privateKey: clientKey,
      keepaliveInterval: 30_000, // idle connections to the sandbox drop within minutes
      hostVerifier: (key: Buffer) => key.toString("base64") === hostKey,
    });
  });
}

// serves one ssh connection
function serve(stream: Duplex, env: Env, ctx: ExecutionContext, keys: Keys, cache?: string) {
  const allowed = env.AUTHORIZED_KEYS.split("\n").filter(Boolean).map(parseKey);
  const server = new ssh2.Server({ hostKeys: [keys.host] }, (client) =>
    client
      .on("error", (e) => console.error("ssh", e))
      .on("authentication", (auth) => {
        if (auth.method !== "publickey") return auth.reject(["publickey"]);
        const key = allowed.find((k) => k.getPublicSSH().equals(auth.key.data));
        if (key && (!auth.signature || (auth.blob && key.verify(auth.blob, auth.signature, auth.hashAlgo)))) {
          auth.accept();
        } else auth.reject();
      })
      .on("session", (accept) =>
        accept().on("exec", (accept, reject, { command }) => {
          if (command !== "nix-daemon --stdio") return reject();
          const channel = accept();
          let closed = false;
          channel.on("close", () => (closed = true));
          const pool = env.POOL.getByName("pool");
          const job = pool
            .lease(cache)
            .then(async (sb) => {
              if (!closed)
                await bridge(channel, sb, keys.client).catch((e) => pool.fail(sb.id, e).then(() => Promise.reject(e)));
              await pool.release(sb.id);
            })
            .catch((e) => {
              console.error(e);
              channel.stderr.write(`boat-nix-builder: ${e}\n`);
              channel.exit(1);
              channel.end();
            });
          ctx.waitUntil(job);
        }),
      ),
  );
  return new Promise((done) => {
    stream.on("close", done);
    server.injectSocket(stream);
  });
}

// nix binary cache on R2, for the sandboxes
async function cache(req: Request, bucket: R2Bucket, cacheToken: string, path: string) {
  const enc = new TextEncoder();
  const given = enc.encode(req.headers.get("authorization") ?? "");
  const want = enc.encode(`Basic ${btoa(`nix:${cacheToken}`)}`);
  if (given.byteLength !== want.byteLength || !crypto.subtle.timingSafeEqual(given, want)) {
    return new Response(null, { status: 401 });
  }
  if (path === "nix-cache-info") return new Response("StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 30\n");
  if (req.method === "PUT") return bucket.put(path, req.body).then(() => new Response());
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405 });
  const object = await bucket.get(path);
  return object ? new Response(object.body) : new Response(null, { status: 404 });
}

// a websocket as a node stream
function wsStream(ws: WebSocket) {
  const stream = new Duplex({
    read() {},
    write(chunk, _, cb) {
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) return cb(new Error("websocket closed"));
      ws.send(chunk);
      cb();
    },
    final(cb) {
      ws.close();
      cb();
    },
  });
  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", (e) =>
    e.data instanceof ArrayBuffer
      ? stream.push(Buffer.from(e.data))
      : stream.destroy(new Error("websocket: text frame")),
  );
  ws.addEventListener("close", () => stream.destroy());
  ws.accept();
  return stream;
}

let keys: Promise<Keys> | undefined; // per isolate: they never change

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    keys ??= env.POOL.getByName("pool").keys();
    const { host, cacheKey, cacheToken } = await keys;
    if (env.CACHE && url.pathname.startsWith("/cache/")) {
      return cache(req, env.CACHE, cacheToken, url.pathname.slice("/cache/".length));
    }
    if (url.pathname === "/cache-key") {
      const [name, secret = ""] = cacheKey.split(":");
      return new Response(`${name}:${Buffer.from(secret, "base64").subarray(32).toString("base64")}\n`);
    }
    if (req.headers.get("upgrade") !== "websocket") return new Response(`${publicKey(host)}\n`);
    const { 0: client, 1: server } = new WebSocketPair();
    const store = env.CACHE_URL || (env.CACHE && `${url.origin}/cache`);
    ctx.waitUntil(serve(wsStream(server), env, ctx, await keys, store));
    return new Response(null, { status: 101, webSocket: client });
  },
} satisfies ExportedHandler<Env>;
