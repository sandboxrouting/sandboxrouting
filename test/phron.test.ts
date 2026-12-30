// Phron speaks E2B's API, so it shares the e2b adapter's code. Driven against the same local
// stand-in, checking what differs: the key, the endpoint and the size on create.
import { describe, expect, it, vi } from "vitest";
import { e2bMock } from "./e2bmock.js";
import { lifecycle, routerFor } from "./restmock.js";
import { phronProvider, phronSize, phronType } from "../src/providers/phron.js";

describe("phron (E2B API)", () => {
  it("creates, runs commands and kills, with the size, metadata and envVars", async () => {
    const api = await e2bMock({ key: "phron_test" });
    const { router } = routerFor(phronProvider, { PHRON_API_KEY: "phron_test", PHRON_API_URL: api.url, E2B_SANDBOX_URL: api.url });
    await lifecycle(router, { files: true });
    const create = api.bodies.find((b) => b.route === "POST /v2/sandboxes")!;
    expect(create.body).toEqual({ templateID: "base", timeout: 120, cpuCount: 2, memoryMB: 4096, metadata: expect.objectContaining({ "sandboxrouting.id": expect.any(String) }), envVars: {} });
    expect(api.seen).toContain("DELETE /sandboxes/sbx-1");
  });

  it("starts a Standard Devbox from the computer template", async () => {
    const api = await e2bMock({ key: "phron_test" });
    const ctx = { env: { PHRON_API_KEY: "phron_test", PHRON_API_URL: api.url }, options: {} };
    await phronProvider.create({ cpu: 4, memoryMiB: 8192, timeoutSec: 60, env: { A: "1" }, metadata: { k: "v" }, nativeTemplate: "computer" }, ctx);
    expect(api.bodies[0]!.body).toEqual({ templateID: "computer", timeout: 60, cpuCount: 4, memoryMB: 8192, metadata: { k: "v" }, envVars: { A: "1" } });
  });

  it("reaches api.phronsandbox.com whatever the E2B variables say, unless PHRON_* override it", async () => {
    const urls: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      urls.push(String(url));
      return new Response("{}", { status: 500 });
    });
    const spec = { cpu: 2, memoryMiB: 4096, timeoutSec: 60, env: {}, metadata: {} };
    const env = { PHRON_API_KEY: "k", E2B_DOMAIN: "e2b.example", E2B_API_URL: "https://api.e2b.example" };
    try {
      for (const extra of [{}, { PHRON_DOMAIN: "phron.example" }, { PHRON_API_URL: "https://gateway.example/" }]) {
        await phronProvider.create(spec, { env: { ...env, ...extra }, options: {} }).catch(() => undefined);
      }
    } finally {
      spy.mockRestore();
    }
    expect(urls).toEqual(["https://api.phronsandbox.com/v2/sandboxes", "https://api.phron.example/v2/sandboxes", "https://gateway.example/v2/sandboxes"]);
  });

  it("rounds a Standard Sandbox up to an offered size, and leaves one past the largest to be refused", () => {
    expect(phronSize(1, 512)).toEqual({ cpuCount: 1, memoryMB: 2048 });
    expect(phronSize(3, 4096)).toEqual({ cpuCount: 4, memoryMB: 8192 });
    expect(phronSize(1, 8192)).toEqual({ cpuCount: 2, memoryMB: 8192 });
    expect(phronSize(2, 3 * 1024)).toEqual({ cpuCount: 2, memoryMB: 4096 });
    expect(phronSize(2, 5 * 1024)).toEqual({ cpuCount: 2, memoryMB: 6144 });
    expect(phronSize(24, 96 * 1024)).toEqual({ cpuCount: 24, memoryMB: 96 * 1024 });
    expect(phronSize(32, 4096)).toEqual({ cpuCount: 32, memoryMB: 4096 });
  });

  it("sizes each Devbox by its own list", () => {
    expect(phronType("code")).toBe("standard-sandbox");
    expect(phronType("computer@disk=40")).toBe("standard-devbox");
    expect(phronType("computer@cpu=performance@hel1")).toBe("performance-devbox");
    expect(phronSize(16, 32 * 1024, "standard-devbox")).toEqual({ cpuCount: 16, memoryMB: 32 * 1024 });
    expect(phronSize(1, 40 * 1024, "standard-devbox")).toEqual({ cpuCount: 1, memoryMB: 40 * 1024 });
    expect(phronSize(2, 12 * 1024, "performance-devbox")).toEqual({ cpuCount: 2, memoryMB: 12 * 1024 });
    expect(phronSize(16, 80 * 1024, "performance-devbox")).toEqual({ cpuCount: 16, memoryMB: 96 * 1024 });
  });

  it("starts a Performance Devbox with its own sizes", async () => {
    const api = await e2bMock({ key: "phron_test" });
    const ctx = { env: { PHRON_API_KEY: "phron_test", PHRON_API_URL: api.url }, options: {} };
    await phronProvider.create({ cpu: 2, memoryMiB: 12288, timeoutSec: 60, env: {}, metadata: {}, nativeTemplate: "computer@cpu=performance" }, ctx);
    expect(api.bodies[0]!.body).toMatchObject({ templateID: "computer@cpu=performance", cpuCount: 2, memoryMB: 12288 });
  });
});
