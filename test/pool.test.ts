import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it, vi } from "vitest";
import type { Pool } from "../src/index";
import { publicKey, sshKey } from "../src/keys";

// boat's api, in memory
interface Fake {
  id: string;
  state: string;
  setupStatus: string;
  snapshotCompletedAt?: string;
  daemons: number;
  resumeError?: string;
  uncached?: boolean;
  starts: number;
}
const sandboxes = new Map<string, Fake>();
const calls: string[] = [];
let made = 0;
let failStart = false;
const START = "systemctl restart systemd-binfmt"; // vitest.config.ts

function boat(id: string) {
  const sb = { id: `bx_${++made}`, state: "running", setupStatus: "done", daemons: 0, starts: 0 };
  sandboxes.set(sb.id, sb);
  return Response.json({ sandbox: { id: sb.id } });
}

async function api(input: RequestInfo | URL, init?: RequestInit) {
  const req = new Request(input, init);
  const path = new URL(req.url).pathname.replace("/api/v1", "");
  calls.push(`${req.method} ${path}`);
  const [, , id, action = ""] = path.split("/");
  if (!id) return boat("");
  const sb = sandboxes.get(id);
  if (!sb) return new Response("not_found", { status: 404 });
  switch (`${req.method} ${action}`) {
    case "GET ":
      return Response.json({ sandbox: sb });
    case "POST fork":
      return boat(id);
    case "POST sshkey":
      return Response.json({ sshEndpoint: `${id}.boat:22`, hostKey: `ssh-ed25519 KEY${id}` });
    case "POST resume":
      if (sb.resumeError) return new Response(sb.resumeError, { status: 400 });
      sb.state = "running";
      return Response.json({});
    case "POST stop":
      sb.state = "archived";
      return Response.json({});
    case "POST commands": {
      const { command } = await req.json<{ command: string }>();
      if (command.includes("/etc/nix/uncached"))
        return Response.json({ success: !sb.uncached, exitCode: sb.uncached ? 1 : 0, stdout: "", stderr: "" });
      if (command !== START)
        return Response.json({ success: true, exitCode: 0, stdout: `${sb.daemons}\n`, stderr: "" });
      sb.starts++;
      return Response.json({ success: !failStart, exitCode: failStart ? 1 : 0, stdout: "", stderr: "" });
    }
    case "PATCH ":
      return Response.json({});
    case "DELETE ":
      sandboxes.delete(id);
      return Response.json({});
  }
  return new Response(`unexpected ${req.method} ${path}`, { status: 500 });
}

beforeEach(() => {
  failStart = false;
  sandboxes.clear();
  calls.length = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(api);
});

const pool = () => env.POOL.getByName(crypto.randomUUID());
const state = (stub: DurableObjectStub<Pool>, id: string) =>
  runInDurableObject(stub, (p: Pool) => p.sandboxes.get(id)?.state);
// as if every sandbox entered its state eleven minutes ago
const age = (stub: DurableObjectStub<Pool>) =>
  runInDurableObject(stub, (p: Pool) =>
    p.sandboxes.forEach((sb) => p.sandboxes.set(sb.id, { ...sb, since: sb.since - 11 * 60_000 })),
  );

it("sets up a sandbox, then reuses it once released", async () => {
  const stub = pool();
  const a = await stub.lease();
  expect(a).toMatchObject({ state: "busy", endpoint: `${a.id}.boat:22`, hostKey: `KEY${a.id}` });
  await stub.release(a.id);
  expect((await stub.lease()).id).toBe(a.id);
  expect(calls.filter((c) => c === "POST /sandboxes")).toHaveLength(1);
});

it("forks a sandbox whose snapshot postdates its setup, else sets up another", async () => {
  const stub = pool();
  const a = await stub.lease();
  const fake = sandboxes.get(a.id);
  if (!fake) throw new Error("no fake");
  fake.snapshotCompletedAt = "2000-01-01T00:00:00Z";
  await stub.lease();
  expect(calls).not.toContain(`POST /sandboxes/${a.id}/fork`);
  fake.snapshotCompletedAt = "2100-01-01T00:00:00Z";
  await stub.lease();
  expect(calls).toContain(`POST /sandboxes/${a.id}/fork`);
});

it("drops a sandbox that fails to resume and leases another", async () => {
  const stub = pool();
  const a = await stub.lease();
  await stub.release(a.id);
  await age(stub);
  await runDurableObjectAlarm(stub);
  expect(await state(stub, a.id)).toBe("stopped");
  const fake = sandboxes.get(a.id);
  if (!fake) throw new Error("no fake");
  fake.resumeError = "snapshot_data_expired";
  const b = await stub.lease();
  expect(b.id).not.toBe(a.id);
  expect(calls).toContain(`DELETE /sandboxes/${a.id}`);
  expect(await state(stub, a.id)).toBeUndefined();
});

it("alarm renews, frees lost leases, stops idle sandboxes and fails broken ones alone", async () => {
  const stub = pool();
  const [renewed, lost, idle, broken] = [
    await stub.lease(),
    await stub.lease(),
    await stub.lease(),
    await stub.lease(),
  ];
  await stub.release(idle.id);
  const fake = sandboxes.get(renewed.id);
  if (!fake) throw new Error("no fake");
  fake.daemons = 1;
  sandboxes.delete(broken.id);
  await age(stub);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await state(stub, renewed.id)).toBe("busy");
  expect(calls).toContain(`PATCH /sandboxes/${renewed.id}`);
  expect(await state(stub, lost.id)).toBe("free");
  expect(await state(stub, idle.id)).toBe("stopped");
  expect(calls).toContain(`POST /sandboxes/${idle.id}/stop`);
  expect(await state(stub, broken.id)).toBeUndefined();
  expect(await runInDurableObject(stub, (_: Pool, s) => s.storage.getAlarm())).not.toBeNull();
});

it("runs START on each sandbox it starts, not on one it reuses", async () => {
  const stub = pool();
  const a = await stub.lease();
  await stub.release(a.id);
  await stub.lease();
  expect(sandboxes.get(a.id)?.starts).toBe(1);
  await stub.release(a.id);
  await age(stub);
  await runDurableObjectAlarm(stub);
  await stub.lease();
  expect(sandboxes.get(a.id)?.starts).toBe(2);
});

it("fails a sandbox whose START fails", async () => {
  const stub = pool();
  failStart = true;
  const error = await stub.lease().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(String(error)).toContain("exit 1");
  expect(sandboxes.size).toBe(0);
});

it("drops a sandbox whose upload to the cache failed when released", async () => {
  const stub = pool();
  const a = await stub.lease();
  const fake = sandboxes.get(a.id);
  if (fake) fake.uncached = true;
  await stub.release(a.id);
  expect(sandboxes.has(a.id)).toBe(false);
  expect(await state(stub, a.id)).toBeUndefined();
  expect((await stub.lease()).id).not.toBe(a.id);
});

it("generates ssh keys that parse back, whatever their leading bytes", async () => {
  for (let i = 0; i < 1000; i++) expect(publicKey(await sshKey())).toMatch(/^ssh-ed25519 /);
});
