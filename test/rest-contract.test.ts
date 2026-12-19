// The REST contract in docs/rest.md, pinned. A code hub's client (written in another language, in
// another repo) is built against that document, so this test talks to `sbr serve` with plain
// fetch, never connectRouter (which could hide a change by adapting to it), and the shapes it
// expects are written out here, not derived from the types: a renamed field fails it.
//
// Two parts: the hub's seven calls and their failures, by hand; then every example in
// docs/rest.md, run as written against a fresh server, so the document's examples stay true.

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { createServer, defineProvider, MemoryEnvironmentStore, MemoryLedger, SandboxRouter, type BrokerClient } from "../src/index.js";
import { fakeProvider } from "./fake.js";

const TOKEN = "contract-token";

const servers: Server[] = [];
afterEach(async () => {
  while (servers.length) await new Promise((r) => servers.pop()!.close(r));
});

/** A provider the hub's create can land on: a custom image, gVisor, and a timeout that can change. */
function hubProvider(o: { createDelayMs?: number } = {}) {
  const p = fakeProvider({ id: "fake", tier: { kind: "monthly-credit", usd: 30 }, capabilities: ["customImage", "fileList"], ...o });
  const timeouts: number[] = [];
  Object.assign(p.info, { isolation: "gvisor" });
  return Object.assign(p, {
    timeouts,
    async setTimeout(_id: string, sec: number) {
      timeouts.push(sec);
    },
  });
}

async function serve(o: { createDelayMs?: number; maxLive?: number; config?: object } = {}) {
  const p = hubProvider({ createDelayMs: o.createDelayMs });
  const router = new SandboxRouter({
    providers: [p],
    config: { serverToken: TOKEN, ...o.config },
    ledger: new MemoryLedger(),
    env: {},
    ...(o.maxLive === undefined ? {} : { maxLive: o.maxLive }),
  });
  const server = createServer(router, { heartbeatMs: 60_000 }).listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise((ok) => server.once("listening", ok));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, p };
}

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

async function call(
  base: string,
  method: string,
  path: string,
  o: { json?: unknown; raw?: string; token?: string | null; headers?: Record<string, string> } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  const token = o.token === undefined ? TOKEN : o.token;
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  let body: string | undefined;
  if (o.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(o.json);
  } else if (o.raw !== undefined) {
    headers["content-type"] = "application/octet-stream";
    body = o.raw;
  }
  Object.assign(headers, o.headers);
  const res = await fetch(`${base}${path}`, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: res.status, headers: res.headers, text, body: parsed };
}

type Kind = "string" | "number" | "boolean" | "object" | "array" | "null";
function kindOf(v: unknown): Kind {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v as Kind;
}

/** The exact keys of `o`, each with its JSON type. */
function expectShape(o: unknown, shape: Record<string, Kind>) {
  expect(kindOf(o)).toBe("object");
  const got = Object.fromEntries(Object.entries(o as Record<string, unknown>).map(([k, v]) => [k, kindOf(v)]));
  expect(got).toEqual(shape);
}

// The shapes, written out. A change here is a change to docs/rest.md's stable part.
const LIVE: Record<string, Kind> = {
  id: "string",
  provider: "string",
  providerSandboxId: "string",
  state: "string",
  cpu: "number",
  memoryMiB: "number",
  createdAt: "string",
  expiresAt: "string",
  costUsd: "number",
  metadata: "object",
};
const STOPPED: Record<string, Kind> = {
  id: "string",
  provider: "string",
  providerSandboxId: "string",
  state: "string",
  cpu: "number",
  memoryMiB: "number",
  createdAt: "string",
  endedAt: "string",
  costUsd: "number",
  metadata: "object",
};
const CREATED = { ...LIVE, route: "array" } as Record<string, Kind>;
const CREATED_ATTEMPT: Record<string, Kind> = { provider: "string", outcome: "string", detail: "string", lane: "string", billing: "string" };
const SKIPPED_ATTEMPT: Record<string, Kind> = { provider: "string", outcome: "string", detail: "string" };
const ERROR: Record<string, Kind> = { error: "string" };
const KINDED: Record<string, Kind> = { error: "string", kind: "string" };
const KINDED_PROVIDER: Record<string, Kind> = { error: "string", kind: "string", provider: "string" };
const NO_PROVIDER: Record<string, Kind> = { error: "string", attempts: "array" };
const EXEC: Record<string, Kind> = { stdout: "string", stderr: "string", exitCode: "number" };

const JOB = "3f2c9a1e-7b4d-4c8e-9a6f-0d1e2b3c4d5e";
const hubSpec = {
  image: "ghcr.io/example/runner-image:1",
  cpu: 2,
  memoryMiB: 4096,
  timeoutSec: 22_500,
  env: { HUB_URL: "https://hub.example" },
  metadata: { "hub.job": JOB, "hub.run": "run-42", "hub.repo": "acme/web" },
  minIsolation: "gvisor",
  exclude: ["some-provider"],
  execTimeoutSec: 120,
};

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

describe("REST contract: the hub's calls (docs/rest.md, stable)", () => {
  it("1. create: 201 with the sandbox; a repeat of the key: 200 with the same one", async () => {
    const { base, p } = await serve();
    const key = `job-${JOB}-1`;
    const first = await call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": key } });
    expect(first.status).toBe(201);
    expect(first.headers.get("content-type")).toBe("application/json");
    expectShape(first.body, CREATED);
    expect(first.body.id).toMatch(/^sbr_[A-Za-z0-9_-]+$/);
    expect(first.body.provider).toBe("fake");
    expect(first.body.state).toBe("running");
    expect(first.body.cpu).toBe(2);
    expect(first.body.memoryMiB).toBe(4096);
    expect(first.body.createdAt).toMatch(ISO);
    expect(first.body.expiresAt).toMatch(ISO);
    // The deadline counts from when the provider answered, a moment after createdAt.
    const life = Date.parse(first.body.expiresAt) - Date.parse(first.body.createdAt);
    expect(life).toBeGreaterThanOrEqual(22_500_000);
    expect(life).toBeLessThan(22_510_000);
    // The caller's keys come back as sent; the router's own are all under sandboxrouting.
    const meta = first.body.metadata as Record<string, unknown>;
    for (const [k, v] of Object.entries(hubSpec.metadata)) expect(meta[k]).toBe(v);
    for (const [k, v] of Object.entries(meta)) {
      expect(typeof v).toBe("string");
      if (!(k in hubSpec.metadata)) expect(k.startsWith("sandboxrouting.")).toBe(true);
    }
    expect(first.body.route).toHaveLength(1);
    expectShape(first.body.route[0], CREATED_ATTEMPT);
    expect(first.body.route[0]).toMatchObject({ provider: "fake", outcome: "created" });

    const again = await call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": key } });
    expect(again.status).toBe(200);
    expectShape(again.body, CREATED);
    expect(again.body.id).toBe(first.body.id);
    expect(again.body.route).toEqual([]);
    expect(p.created).toHaveLength(1);

    // Another key is another sandbox.
    const other = await call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": `job-${JOB}-2` } });
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);
  });

  it("1. create: 409 with retry-after: 2 while the key's first create is still running", async () => {
    const { base, p } = await serve({ createDelayMs: 300 });
    const key = `job-${JOB}-1`;
    const slow = call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": key } });
    await new Promise((r) => setTimeout(r, 100));
    const busy = await call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": key } });
    expect(busy.status).toBe(409);
    expect(busy.headers.get("retry-after")).toBe("2");
    expectShape(busy.body, KINDED);
    expect(busy.body.kind).toBe("conflict");
    const first = await slow;
    expect(first.status).toBe(201);
    const after = await call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": key } });
    expect(after.status).toBe(200);
    expect(after.body.id).toBe(first.body.id);
    expect(p.created).toHaveLength(1);
  });

  it("1. create: the failures it can answer with", async () => {
    const { base, p } = await serve({ maxLive: 1 });
    // A key that isn't 1 to 200 of [A-Za-z0-9._:-].
    const badKey = await call(base, "POST", "/v1/sandboxes", { json: hubSpec, headers: { "idempotency-key": "job 1" } });
    expect(badKey.status).toBe(400);
    expectShape(badKey.body, KINDED);
    expect(badKey.body.kind).toBe("invalid");

    // A metadata key in the router's namespace.
    const reserved = await call(base, "POST", "/v1/sandboxes", { json: { ...hubSpec, metadata: { "sandboxrouting.owner": "me" } } });
    expect(reserved.status).toBe(400);
    expectShape(reserved.body, KINDED);
    expect(reserved.body.kind).toBe("invalid");

    // A body that isn't JSON.
    const notJson = await call(base, "POST", "/v1/sandboxes", { raw: "{nope", headers: { "content-type": "application/json" } });
    expect(notJson.status).toBe(400);
    expectShape(notJson.body, ERROR);

    // No provider can take it: 503 with every provider's reason.
    const none = await call(base, "POST", "/v1/sandboxes", { json: { ...hubSpec, minIsolation: "microvm" } });
    expect(none.status).toBe(503);
    expectShape(none.body, NO_PROVIDER);
    expect(none.body.attempts).toHaveLength(1);
    expectShape(none.body.attempts[0], SKIPPED_ATTEMPT);
    expect(none.body.attempts[0]).toMatchObject({ provider: "fake", outcome: "skipped" });

    // Quota: this router may hold one live sandbox.
    expect((await call(base, "POST", "/v1/sandboxes", { json: hubSpec })).status).toBe(201);
    const quota = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    expect(quota.status).toBe(402);
    expectShape(quota.body, KINDED);
    expect(quota.body.kind).toBe("quota");
    expect(p.created).toHaveLength(1);
  });

  it("2-4. writes the runner's secret, runs the launch script, checks the process", async () => {
    const { base, p } = await serve();
    const { body: sbx } = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    const secret = "lgs_0123456789abcdefghijklmnopqrstuvwxyzABCD"; // 44 bytes
    const path = `/tmp/runner-${JOB}/secret`;
    const put = await call(base, "PUT", `/v1/sandboxes/${sbx.id}/files?path=${encodeURIComponent(path)}`, { raw: secret });
    expect(put.status).toBe(200);
    expectShape(put.body, { ok: "boolean" });
    expect(put.body.ok).toBe(true);
    expect(new TextDecoder().decode(p.files.get(`${sbx.providerSandboxId}:${path}`))).toBe(secret);

    const launch = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: { command: "sh /tmp/launch.sh", timeoutSec: 120 } });
    expect(launch.status).toBe(200);
    expect(launch.headers.get("content-type")).toBe("application/json");
    expectShape(launch.body, EXEC);
    expect(launch.body.exitCode).toBe(0);

    const alive = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: { command: "kill -0 4242" } });
    expect(alive.status).toBe(200);
    expectShape(alive.body, EXEC);
    expect(alive.body.exitCode).toBe(0);

    // A command that fails is still a 200: the exit code is the answer.
    const failed = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: { command: "exit 1" } });
    expect(failed.status).toBe(200);
    expect(failed.body.exitCode).toBe(1);

    const noCommand = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: {} });
    expect(noCommand.status).toBe(400);
    expectShape(noCommand.body, ERROR);
  });

  it("6. kill: 200 with the stopped sandbox, safe twice; an unknown id is 404", async () => {
    const { base, p } = await serve();
    const { body: sbx } = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    const killed = await call(base, "DELETE", `/v1/sandboxes/${sbx.id}`);
    expect(killed.status).toBe(200);
    expectShape(killed.body, STOPPED);
    expect(killed.body.state).toBe("stopped");
    expect(killed.body.endedAt).toMatch(ISO);
    const twice = await call(base, "DELETE", `/v1/sandboxes/${sbx.id}`);
    expect(twice.status).toBe(200);
    expectShape(twice.body, STOPPED);
    expect(p.killed).toEqual([sbx.providerSandboxId, sbx.providerSandboxId]);

    const unknown = await call(base, "DELETE", "/v1/sandboxes/sbr_nosuchsandbox0");
    expect(unknown.status).toBe(404);
    expectShape(unknown.body, KINDED);
    expect(unknown.body.kind).toBe("not_found");

    // A call on a sandbox that is gone: the provider's 404.
    const gone = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: { command: "true" } });
    expect(gone.status).toBe(404);
    expectShape(gone.body, KINDED_PROVIDER);
    expect(gone.body).toMatchObject({ kind: "not_found", provider: "fake" });
  });

  it("7. list: the live sandboxes, newest first, with id, state, createdAt and metadata", async () => {
    const { base } = await serve();
    const a = (await call(base, "POST", "/v1/sandboxes", { json: hubSpec })).body;
    await new Promise((r) => setTimeout(r, 5));
    const b = (await call(base, "POST", "/v1/sandboxes", { json: { ...hubSpec, metadata: { "hub.job": "other" } } })).body;
    const c = (await call(base, "POST", "/v1/sandboxes", { json: hubSpec })).body;
    await call(base, "DELETE", `/v1/sandboxes/${c.id}`);

    const live = await call(base, "GET", "/v1/sandboxes");
    expect(live.status).toBe(200);
    expect(kindOf(live.body)).toBe("array");
    expect(live.body.map((s: { id: string }) => s.id)).toEqual([b.id, a.id]);
    for (const s of live.body) expectShape(s, LIVE);
    expect(live.body[0].metadata["hub.job"]).toBe("other");

    const all = await call(base, "GET", "/v1/sandboxes?all=1");
    expect(all.body.map((s: { id: string }) => s.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expectShape(all.body.find((s: { id: string }) => s.id === c.id), STOPPED);
  });

  it("7. list, filtered: metadata.<key>=<value>, repeatable, every one must match", async () => {
    const { base } = await serve();
    const a = (await call(base, "POST", "/v1/sandboxes", { json: hubSpec })).body;
    const b = (await call(base, "POST", "/v1/sandboxes", { json: { ...hubSpec, metadata: { ...hubSpec.metadata, "hub.job": "other" } } })).body;
    const c = (await call(base, "POST", "/v1/sandboxes", { json: { ...hubSpec, metadata: { "hub.job": "x" } } })).body;
    const ids = async (query: string) => {
      const r = await call(base, "GET", `/v1/sandboxes?${query}`);
      expect(r.status, r.text).toBe(200);
      expect(kindOf(r.body)).toBe("array");
      for (const s of r.body) expectShape(s, LIVE);
      return r.body.map((s: { id: string }) => s.id).sort();
    };
    expect(await ids("metadata.hub.repo=acme%2Fweb")).toEqual([a.id, b.id].sort());
    expect(await ids(`metadata.hub.repo=acme%2Fweb&metadata.hub.job=${JOB}`)).toEqual([a.id]);
    // The same key twice: both values must match, so with two different values nothing does.
    expect(await ids(`metadata.hub.job=${JOB}&metadata.hub.job=${JOB}`)).toEqual([a.id]);
    expect(await ids(`metadata.hub.job=${JOB}&metadata.hub.job=other`)).toEqual([]);
    expect(await ids("metadata.hub.repo=ACME%2Fweb")).toEqual([]);
    expect(await ids("metadata.hub.repo=")).toEqual([]);
    expect(await ids("metadata.nobody=x")).toEqual([]);
    // Keys that name an object's own machinery are keys like any other.
    expect(await ids("metadata.__proto__=p")).toEqual([]);
    expect(await ids("metadata.constructor=x")).toEqual([]);
    expect(await ids("metadata.hub.job=x")).toEqual([c.id]);
    expect(await ids("unknown=1")).toEqual([a.id, b.id, c.id].sort());

    // It combines with all=1.
    await call(base, "DELETE", `/v1/sandboxes/${b.id}`);
    expect(await ids("metadata.hub.job=other")).toEqual([]);
    const all = await call(base, "GET", "/v1/sandboxes?all=1&metadata.hub.job=other");
    expect(all.body.map((s: { id: string }) => s.id)).toEqual([b.id]);
    expectShape(all.body[0], STOPPED);

    const bad = await call(base, "GET", "/v1/sandboxes?metadata.=x");
    expect(bad.status).toBe(400);
    expectShape(bad.body, KINDED);
    expect(bad.body.kind).toBe("invalid");
  });

  it("bearer: a missing or wrong token is 401 {error}, on every route", async () => {
    const { base, p } = await serve();
    for (const token of [null, "wrong", `${TOKEN}x`]) {
      for (const [method, path] of [
        ["POST", "/v1/sandboxes"],
        ["GET", "/v1/sandboxes"],
        ["DELETE", "/v1/sandboxes/sbr_x"],
      ] as const) {
        const r = await call(base, method, path, { token, ...(method === "POST" ? { json: hubSpec } : {}) });
        expect(r.status).toBe(401);
        expect(r.body).toEqual({ error: "unauthorized" });
      }
    }
    expect(p.created).toHaveLength(0);
  });
});

describe("REST contract: the other documented calls", () => {
  it("GET one: the sandbox; an unknown id is 404 {error}", async () => {
    const { base } = await serve();
    const { body: sbx } = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    const one = await call(base, "GET", `/v1/sandboxes/${sbx.id}`);
    expect(one.status).toBe(200);
    expectShape(one.body, LIVE);
    expect(one.body.id).toBe(sbx.id);
    const unknown = await call(base, "GET", "/v1/sandboxes/sbr_nosuchsandbox0");
    expect(unknown.status).toBe(404);
    expectShape(unknown.body, ERROR);
  });

  it("timeout: 200 with the sandbox and its new deadline", async () => {
    const { base, p } = await serve();
    const { body: sbx } = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    const r = await call(base, "POST", `/v1/sandboxes/${sbx.id}/timeout`, { json: { timeoutSec: 600 } });
    expect(r.status).toBe(200);
    expectShape(r.body, LIVE);
    expect(Date.parse(r.body.expiresAt)).toBeLessThan(Date.parse(sbx.expiresAt));
    expect(p.timeouts).toEqual([600]);
  });

  it("streamed exec: one JSON object per line, ending with exactly one exit line", async () => {
    const { base } = await serve();
    const { body: sbx } = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    for (const [command, code] of [
      ["make test", 0],
      ["exit 2", 2],
    ] as const) {
      const r = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: { command }, headers: { accept: "application/x-ndjson" } });
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/x-ndjson");
      const lines = r.text.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      for (const l of lines.slice(0, -1)) {
        if (l.t === "out" || l.t === "err") expectShape(l, { t: "string", d: "string" });
        else expectShape(l, { t: "string" });
        expect(["out", "err", "hb"]).toContain(l.t);
      }
      expect(lines.at(-1)).toEqual({ t: "exit", code });
    }
    // A failure before or during the command is the stream's last line, with the same 200.
    await call(base, "DELETE", `/v1/sandboxes/${sbx.id}`);
    const r = await call(base, "POST", `/v1/sandboxes/${sbx.id}/exec`, { json: { command: "true" }, headers: { accept: "application/x-ndjson" } });
    expect(r.status).toBe(200);
    const last = JSON.parse(r.text.trimEnd().split("\n").at(-1)!) as Record<string, unknown>;
    expectShape(last, { t: "string", kind: "string", message: "string", provider: "string" });
    expect(last).toMatchObject({ t: "error", kind: "not_found", provider: "fake" });
  });
});

// ------------------------------------------------------------------ docs/rest.md's examples

interface Example {
  heading: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
  status: number;
  responseHeaders: Record<string, string>;
  response?: string;
}

/**
 * Every ```http block in docs/rest.md that starts with a request line, paired with the ```http
 * block after it that starts with `HTTP/1.1`.
 */
function examples(): Example[] {
  const text = readFileSync(new URL("../docs/rest.md", import.meta.url), "utf8");
  const out: Example[] = [];
  let heading = "";
  let pending: Omit<Example, "status" | "responseHeaders" | "response"> | undefined;
  const blocks = text.split(/^```/m);
  // Odd indexes are inside fences; the heading is the last one before each block.
  for (let i = 0; i < blocks.length; i++) {
    const part = blocks[i]!;
    if (i % 2 === 0) {
      const hs = [...part.matchAll(/^#{2,4} (.+)$/gm)];
      if (hs.length) heading = hs.at(-1)![1]!;
      continue;
    }
    if (!part.startsWith("http\n")) continue;
    const [head, ...rest] = part.slice(5).split(/\n\n/);
    const lines = head!.split("\n").filter(Boolean);
    const first = lines.shift()!;
    const headers = Object.fromEntries(
      lines.map((l) => {
        const at = l.indexOf(":");
        return [l.slice(0, at).trim().toLowerCase(), l.slice(at + 1).trim()];
      }),
    );
    const payload = rest.join("\n\n").replace(/\n$/, "");
    const status = /^HTTP\/1\.1 (\d{3})/.exec(first);
    if (status) {
      expect(pending, `a response in "${heading}" has no request before it`).toBeDefined();
      out.push({ ...pending!, status: Number(status[1]), responseHeaders: headers, ...(payload ? { response: payload } : {}) });
      pending = undefined;
    } else {
      const [method, path] = first.split(" ");
      pending = { heading, method: method!, path: path!, headers, ...(payload ? { body: payload } : {}) };
    }
  }
  expect(pending, "a request in docs/rest.md has no response after it").toBeUndefined();
  return out;
}

/** The id the examples use for "a sandbox that exists"; the runner makes one and swaps it in. */
const EXAMPLE_ID = "sbr_Xq3pT9vL2mN8";

function shapeOf(v: unknown): unknown {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0])] : [];
  // metadata's keys are data, not shape.
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "metadata" ? "object" : shapeOf(x)]));
  return kindOf(v);
}

describe("REST contract: a sandbox made from an environment (not stable)", () => {
  it("the sandbox object gains environment (name@version), only when it was made from one", async () => {
    const { base } = await serve({ config: { environments: { definitions: { py: { cpu: 2, metadata: { team: "ml" } } } } } });
    const made = await call(base, "POST", "/v1/sandboxes", { json: { environment: "py" } });
    expect(made.status).toBe(201);
    expectShape(made.body, { ...CREATED, environment: "string" });
    expect(made.body.environment).toMatch(/^py@[0-9a-f]{12}$/);
    expect(made.body.metadata["sandboxrouting.environment"]).toBe(made.body.environment);
    expect(made.body.metadata.team).toBe("ml");
    expect(made.body.cpu).toBe(2);
    const got = await call(base, "GET", `/v1/sandboxes/${made.body.id}`);
    expectShape(got.body, { ...LIVE, environment: "string" });
    const killed = await call(base, "DELETE", `/v1/sandboxes/${made.body.id}`);
    expectShape(killed.body, { ...STOPPED, environment: "string" });
    // Without one, the object is exactly as before.
    const plain = await call(base, "POST", "/v1/sandboxes", { json: {} });
    expectShape(plain.body, CREATED);
  });

  it("an unknown environment, or an inline definition, is 400 invalid", async () => {
    const { base } = await serve();
    const unknown = await call(base, "POST", "/v1/sandboxes", { json: { environment: "nope" } });
    expect(unknown.status).toBe(400);
    expectShape(unknown.body, KINDED);
    expect(unknown.body.error).toBe('environment "nope" not found');
    const inline = await call(base, "POST", "/v1/sandboxes", { json: { environment: { name: "x", files: { a: { path: "/etc/passwd" } } } } });
    expect(inline.status).toBe(400);
    expect(inline.body.error).toMatch(/inline definitions are for the SDK only/);
  });
});

describe("REST contract: warnings on the sandbox object (optional, additive)", () => {
  it("GET one carries warnings only when connect found something: a grant's variables this server can't rebuild", async () => {
    // A provider that takes its variables with every command: the ones carrying the box's broker
    // grant need the grant's credential back from the broker in a process that didn't make it.
    const p = defineProvider({
      info: { id: "p", name: "p", homepage: "https://example.com", env: [], capabilities: [], isolation: "microvm", envAtCreate: false, freeTier: { tier: { kind: "unlimited" } }, pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 } },
      create: async () => ({ providerSandboxId: `p-${Math.random().toString(36).slice(2)}` }),
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      kill: async () => undefined,
    });
    const broker: BrokerClient = {
      url: "https://broker.example",
      resolves: false,
      grant: async () => ({ token: "sbr_gt_CONTRACT0123456789" }),
      extend: async () => undefined,
      revoke: async () => undefined,
      credential: async (id) => {
        throw Object.assign(new Error(`no grant ${id}: revoked, or never made`), { kind: "not_found" });
      },
    };
    vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    const ledger = new MemoryLedger();
    const routerOf = (b: BrokerClient) => new SandboxRouter({ providers: [p], ledger, env: {}, environments: new MemoryEnvironmentStore([]), broker: b, config: { serverToken: TOKEN } });
    const made = await routerOf({ ...broker, credential: async () => ({ token: "sbr_gt_CONTRACT0123456789" }) }).create({ secrets: { OPENAI_API_KEY: { preset: "openai", value: "sk-contract-0123456789" } } });
    const plain = await routerOf(broker).create({});
    const server = createServer(routerOf(broker), { heartbeatMs: 60_000 }).listen(0, "127.0.0.1");
    servers.push(server);
    await new Promise((ok) => server.once("listening", ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const one = await call(base, "GET", `/v1/sandboxes/${made.id}`);
    expect(one.status).toBe(200);
    expectShape(one.body, { ...LIVE, warnings: "array" });
    expect(one.body.warnings).toEqual([expect.stringMatching(/^commands run without the variables that carry its broker grant \(OPENAI_BASE_URL\): no grant sbr_\S+: revoked, or never made$/)]);
    // Nothing to say: no key at all, never [].
    expectShape((await call(base, "GET", `/v1/sandboxes/${plain.id}`)).body, LIVE);
    // The list and the kill never carry it.
    for (const s of (await call(base, "GET", "/v1/sandboxes")).body) expectShape(s, LIVE);
    expectShape((await call(base, "DELETE", `/v1/sandboxes/${made.id}`)).body, STOPPED);
    expectShape((await call(base, "GET", `/v1/sandboxes/${made.id}`)).body, STOPPED);
    vi.restoreAllMocks();
  });
});

describe("REST contract: docs/rest.md's examples, as written", () => {
  const all = examples();

  it("has an example for each of the hub's calls", () => {
    const calls = all.map((e) => `${e.method} ${e.path.replace(EXAMPLE_ID, "{id}").replace(/\?.*$/, "")} ${e.status}`);
    for (const want of [
      "POST /v1/sandboxes 201",
      "POST /v1/sandboxes 200",
      "POST /v1/sandboxes 409",
      "POST /v1/sandboxes 503",
      "PUT /v1/sandboxes/{id}/files 200",
      "POST /v1/sandboxes/{id}/exec 200",
      "DELETE /v1/sandboxes/{id} 200",
      "GET /v1/sandboxes 200",
      "GET /v1/sandboxes/{id} 200",
      "POST /v1/sandboxes/{id}/timeout 200",
    ]) {
      expect(calls).toContain(want);
    }
  });

  it.each(all.map((e, i) => [`${i + 1}. ${e.heading}: ${e.method} ${e.path} → ${e.status}`, e] as const))("%s", async (_name, ex) => {
    const { base } = await serve({ createDelayMs: ex.status === 409 ? 300 : 0 });
    // Every example runs beside one sandbox that exists, which the examples call EXAMPLE_ID.
    const made = await call(base, "POST", "/v1/sandboxes", { json: hubSpec });
    expect(made.status).toBe(201);
    const path = ex.path.replaceAll(EXAMPLE_ID, made.body.id);
    const body = ex.body?.replaceAll(EXAMPLE_ID, made.body.id);
    const headers = { ...ex.headers };
    const token = headers["authorization"]?.replace(/^Bearer /, "");
    delete headers["authorization"];
    const send = () => call(base, ex.method, path, { token: token === "<token>" ? TOKEN : (token ?? null), headers, ...(body === undefined ? {} : { raw: body }) });
    // A repeat (200) or a repeat while creating (409) needs the first create before it.
    let first: Promise<Reply> | undefined;
    if (ex.method === "POST" && ex.path === "/v1/sandboxes" && (ex.status === 200 || ex.status === 409)) {
      first = send();
      if (ex.status === 200) await first;
      else await new Promise((r) => setTimeout(r, 100));
    }
    const got = await send();
    await first;
    expect(got.status, got.text).toBe(ex.status);
    for (const [k, v] of Object.entries(ex.responseHeaders)) expect(got.headers.get(k), k).toBe(v);
    if (ex.response === undefined) return;
    if (ex.responseHeaders["content-type"] === "application/x-ndjson") {
      const lines = (s: string) => s.trimEnd().split("\n").map((l) => shapeOf(JSON.parse(l)));
      expect(lines(got.text)).toEqual(lines(ex.response));
      return;
    }
    expect(shapeOf(got.body)).toEqual(shapeOf(JSON.parse(ex.response)));
  });
});
