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
  daemons: number;
}
const sandboxes = new Map<string, Fake>();
const calls: string[] = [];
let made = 0;
let setupStatus = "done";

async function api(input: RequestInfo | URL, init?: RequestInit) {
  const req = new Request(input, init);
  const path = new URL(req.url).pathname.replace("/api/v1", "");
  calls.push(`${req.method} ${path}`);
  const [, , id, action = ""] = path.split("/");
  if (!id) {
    const sb = { id: `bx_${++made}`, state: "running", setupStatus, daemons: 0 };
    sandboxes.set(sb.id, sb);
    return Response.json({ sandbox: { id: sb.id } });
  }
  const sb = sandboxes.get(id);
  if (!sb) return new Response("not_found", { status: 404 });
  switch (`${req.method} ${action}`) {
    case "GET ":
      return Response.json({ sandbox: sb });
    case "POST sshkey":
      return Response.json({ sshEndpoint: `${id}.boat:22`, hostKey: `ssh-ed25519 KEY${id}` });
    case "POST commands":
      return Response.json({ success: true, exitCode: 0, stdout: `${sb.daemons}\n`, stderr: "" });
    case "PATCH ":
      return Response.json({});
    case "DELETE ":
      if (req.headers.get("x-ascii-confirm-delete") !== id) return new Response("confirm", { status: 409 });
      sandboxes.delete(id);
      return Response.json({});
  }
  return new Response(`unexpected ${req.method} ${path}`, { status: 500 });
}

beforeEach(() => {
  setupStatus = "done";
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

it("sets up a new sandbox for each lease and deletes it on release", async () => {
  const stub = pool();
  const a = await stub.lease();
  expect(a).toMatchObject({ state: "busy", endpoint: `${a.id}.boat:22`, hostKey: `KEY${a.id}` });
  const b = await stub.lease();
  expect(b.id).not.toBe(a.id);
  await stub.release(a.id);
  expect(sandboxes.has(a.id)).toBe(false);
  expect(await state(stub, a.id)).toBeUndefined();
  expect(await state(stub, b.id)).toBe("busy");
});

it("deletes a sandbox whose setup fails", async () => {
  const stub = pool();
  setupStatus = "failed";
  const error = await stub.lease().then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(String(error)).toContain("setup failed");
  expect(sandboxes.size).toBe(0);
});

it("alarm renews builds, deletes lost leases and fails broken sandboxes alone", async () => {
  const stub = pool();
  const [renewed, lost, broken] = [await stub.lease(), await stub.lease(), await stub.lease()];
  const fake = sandboxes.get(renewed.id);
  if (!fake) throw new Error("no fake");
  fake.daemons = 1;
  sandboxes.delete(broken.id);
  await age(stub);
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(await state(stub, renewed.id)).toBe("busy");
  expect(calls).toContain(`PATCH /sandboxes/${renewed.id}`);
  expect(sandboxes.has(lost.id)).toBe(false);
  expect(await state(stub, lost.id)).toBeUndefined();
  expect(await state(stub, broken.id)).toBeUndefined();
  expect(await runInDurableObject(stub, (_: Pool, s) => s.storage.getAlarm())).not.toBeNull();
});

it("stops the alarm once no sandbox is left", async () => {
  const stub = pool();
  const a = await stub.lease();
  await stub.release(a.id);
  await runDurableObjectAlarm(stub);
  expect(await runInDurableObject(stub, (_: Pool, s) => s.storage.getAlarm())).toBeNull();
});

it("generates ssh keys that parse back, whatever their leading bytes", async () => {
  for (let i = 0; i < 1000; i++) expect(publicKey(await sshKey())).toMatch(/^ssh-ed25519 /);
});
