// Modal and BoxLite take a network policy through their SDKs: the exact create options and live
// updates, with the SDKs mocked.

import { describe, expect, it, vi } from "vitest";
import { compileNetwork } from "../src/index.js";
import type { ProviderContext, ResolvedSpec } from "../src/index.js";

const calls: { sdk: string; op: string; arg: unknown }[] = [];
let outbound: { mode: string; allowNet: string[] } = { mode: "enabled", allowNet: [] };
let outboundSticks = true;

vi.mock("modal", () => {
  const sbx = {
    sandboxId: "sb-1",
    setTags: async () => undefined,
    updateNetworkPolicy: async (p: unknown) => void calls.push({ sdk: "modal", op: "updateNetworkPolicy", arg: p }),
  };
  return {
    ModalClient: class {
      apps = { fromName: async () => ({}) };
      images = { fromRegistry: () => ({}), fromName: async () => ({}) };
      sandboxes = {
        create: async (_app: unknown, _image: unknown, opts: unknown) => (calls.push({ sdk: "modal", op: "create", arg: opts }), sbx),
        fromId: async () => sbx,
      };
    },
  };
});

vi.mock("@boxlite-ai/boxlite", () => {
  const box = {
    info: async () => ({ id: "bl-1", cpus: 1, memoryMib: 1024, network: { outbound } }),
    network: {
      updateOutbound: async (spec: { mode: string; allowNet?: string[] }) => {
        calls.push({ sdk: "boxlite", op: "updateOutbound", arg: spec });
        if (outboundSticks) outbound = { mode: spec.mode, allowNet: spec.allowNet ?? [] };
      },
    },
  };
  return {
    BoxliteRestOptions: class {},
    ApiKeyCredential: class {},
    JsBoxlite: { rest: () => ({ create: async (opts: unknown) => (calls.push({ sdk: "boxlite", op: "create", arg: opts }), box), get: async () => box }) },
  };
});

const { modalProvider } = await import("../src/providers/modal.js");
const { boxliteProvider } = await import("../src/providers/boxlite.js");

const ctx: ProviderContext = { env: { MODAL_TOKEN_ID: "i", MODAL_TOKEN_SECRET: "s", BOXLITE_API_KEY: "k" }, options: {} };
const spec = (n?: ReturnType<typeof compileNetwork>): ResolvedSpec =>
  ({ cpu: 2, memoryMiB: 1024, timeoutSec: 300, env: {}, metadata: { "sandboxrouting.id": "sbr_1" }, compiledNetwork: n }) as ResolvedSpec;
const last = (sdk: string, op: string) => calls.filter((c) => c.sdk === sdk && c.op === op).at(-1)?.arg;

describe("modal", () => {
  it("creates with blockNetwork or the two allowlists, and nothing when there is no policy", async () => {
    await modalProvider.create(spec(compileNetwork({ mode: "none" })), ctx);
    expect(last("modal", "create")).toMatchObject({ blockNetwork: true });
    await modalProvider.create(spec(compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.0/24"] })), ctx);
    expect(last("modal", "create")).toMatchObject({ outboundDomainAllowlist: ["pypi.org"], outboundCidrAllowlist: ["203.0.113.0/24"] });
    await modalProvider.create(spec(), ctx);
    const plain = last("modal", "create") as Record<string, unknown>;
    for (const k of ["blockNetwork", "outboundDomainAllowlist", "outboundCidrAllowlist"]) expect(plain).not.toHaveProperty(k);
  });

  it("replaces both dimensions on a running sandbox", async () => {
    await modalProvider.setNetwork!("sb-1", compileNetwork({ mode: "limited", allow: ["pypi.org"] }), ctx);
    expect(last("modal", "updateNetworkPolicy")).toEqual({ outboundDomainAllowlist: ["pypi.org"], outboundCidrAllowlist: [] });
    await modalProvider.setNetwork!("sb-1", compileNetwork({ mode: "none" }), ctx);
    expect(last("modal", "updateNetworkPolicy")).toEqual({ outboundDomainAllowlist: [], outboundCidrAllowlist: [] });
    await expect(modalProvider.setNetwork!("sb-1", compileNetwork({ mode: "open", deny: ["203.0.113.9"] }), ctx)).rejects.toThrow(/can't reopen/);
  });
});

describe("boxlite", () => {
  it("creates with network.outbound, mode always sent", async () => {
    await boxliteProvider.create(spec(compileNetwork({ mode: "limited", allow: ["pypi.org", "203.0.113.7"] })), ctx);
    expect(last("boxlite", "create")).toMatchObject({ network: { outbound: { mode: "enabled", allowNet: ["pypi.org", "203.0.113.7/32"] } } });
    await boxliteProvider.create(spec(compileNetwork({ mode: "none" })), ctx);
    expect(last("boxlite", "create")).toMatchObject({ network: { outbound: { mode: "disabled" } } });
    await boxliteProvider.create(spec(), ctx);
    expect(last("boxlite", "create")).not.toHaveProperty("network");
  });

  it("updates outbound on a running box and confirms it from the box's info", async () => {
    await boxliteProvider.setNetwork!("bl-1", compileNetwork({ mode: "limited", allow: ["pypi.org"] }), ctx);
    expect(last("boxlite", "updateOutbound")).toEqual({ mode: "enabled", allowNet: ["pypi.org"] });
    outboundSticks = false;
    await expect(boxliteProvider.setNetwork!("bl-1", compileNetwork({ mode: "none" }), ctx)).rejects.toThrow(/didn't take the network policy/);
  });
});
