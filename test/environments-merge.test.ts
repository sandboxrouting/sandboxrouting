// The merge rules (docs/environments.md, "Merge rules"): one case per row of the table, then
// narrows() and the network entries it compares.

import { describe, expect, it } from "vitest";
import { contentVersion, covers, mergeEnvironment, narrows, parseNetworkEntry, type EnvironmentSpec, type NetworkEntry, type SandboxSpec } from "../src/index.js";

const env = (spec: Omit<EnvironmentSpec, "name">) => contentVersion({ name: "py", ...spec });
const merged = (e: Omit<EnvironmentSpec, "name">, req: SandboxSpec) => mergeEnvironment(env(e), { environment: "py", ...req }).spec;
const refused = (e: Omit<EnvironmentSpec, "name">, req: SandboxSpec) => {
  try {
    mergeEnvironment(env(e), { environment: "py", ...req });
  } catch (err) {
    expect((err as { kind?: string }).kind).toBe("invalid");
    return (err as Error).message;
  }
  throw new Error("expected the merge to be refused");
};

describe("mergeEnvironment: one case per row", () => {
  it("image, template, cpu, memoryMiB, region, strategy, os: the request wins", () => {
    const e = { image: "python:3.12", template: { e2b: "a", daytona: "b" }, cpu: 2, memoryMiB: 2048, region: "eu", strategy: "cheapest", os: "linux" as const };
    expect(merged(e, {})).toMatchObject(e);
    expect(merged(e, { image: "node:22", template: { e2b: "c" }, cpu: 4, memoryMiB: 8192, region: "us", strategy: "fastest", os: "macos" })).toMatchObject({
      image: "node:22",
      template: { e2b: "c", daytona: "b" },
      cpu: 4,
      memoryMiB: 8192,
      region: "us",
      strategy: "fastest",
      os: "macos",
    });
  });

  it("a locked field accepts only its own value", () => {
    const e = { image: "python:3.12", cpu: 2, template: { e2b: "a" }, locked: ["image", "cpu", "template"] as EnvironmentSpec["locked"] };
    expect(refused(e, { image: "node:22" })).toMatch(/environment py: image is locked to "python:3\.12"/);
    expect(refused(e, { cpu: 4 })).toMatch(/cpu is locked/);
    expect(refused(e, { template: { e2b: "other" } })).toMatch(/template is locked/);
    expect(merged(e, { image: "python:3.12", cpu: 2, template: { e2b: "a" } })).toMatchObject({ image: "python:3.12", cpu: 2 });
    // os is never lockable: the request still wins.
    expect(merged({ os: "linux" }, { os: "macos" }).os).toBe("macos");
  });

  it("timeoutSec: the request wins, at most maxTimeoutSec", () => {
    expect(merged({ timeoutSec: 600, maxTimeoutSec: 3600 }, {}).timeoutSec).toBe(600);
    expect(merged({ timeoutSec: 600, maxTimeoutSec: 3600 }, { timeoutSec: 3600 }).timeoutSec).toBe(3600);
    expect(refused({ timeoutSec: 600, maxTimeoutSec: 3600 }, { timeoutSec: 3601 })).toMatch(/timeoutSec 3601 is over its maxTimeoutSec 3600/);
  });

  it("execTimeoutSec: the larger of the two", () => {
    expect(merged({ execTimeoutSec: 60 }, { execTimeoutSec: 30 }).execTimeoutSec).toBe(60);
    expect(merged({ execTimeoutSec: 60 }, { execTimeoutSec: 120 }).execTimeoutSec).toBe(120);
    expect(merged({}, { execTimeoutSec: 5 }).execTimeoutSec).toBe(5);
  });

  it("env: by key, the request wins, unless locked; never a key the environment brokers", () => {
    expect(merged({ env: { A: "1", B: "2" } }, { env: { B: "3", C: "4" } }).env).toEqual({ A: "1", B: "3", C: "4" });
    expect(refused({ env: { A: "1" }, locked: ["env"] }, { env: { A: "2" } })).toMatch(/env is locked; the request can't set A/);
    expect(merged({ env: { A: "1" }, locked: ["env"] }, { env: { A: "1" } }).env).toEqual({ A: "1" });
    expect(refused({ secrets: { OPENAI_API_KEY: { ref: "op://v/i/f", preset: "openai" } } }, { env: { OPENAI_API_KEY: "sk-x" } })).toMatch(
      /OPENAI_API_KEY is a brokered secret of the environment/,
    );
  });

  it("envFrom: the environment's first, then the request's", () => {
    const a = { onepassword: { environment: "a" } };
    const b = { onepassword: { environment: "b" } };
    expect(merged({ envFrom: [a] }, { envFrom: [b] }).envFrom).toEqual([a, b]);
  });

  it("secrets: a union; a name in both is invalid", () => {
    const s1 = { ref: "op://v/a/f", hosts: ["a.example.com"] };
    const s2 = { ref: "op://v/b/f", hosts: ["b.example.com"] };
    expect(merged({ secrets: { A: s1 } }, { secrets: { B: s2 } }).secrets).toEqual({ A: s1, B: s2 });
    expect(refused({ secrets: { A: s1 } }, { secrets: { A: s2 } })).toMatch(/secrets\.A is already a secret of the environment/);
    expect(refused({ env: { A: "plain" } }, { secrets: { A: s2 } })).toMatch(/A is a variable of the environment/);
  });

  it("minSecretProtection, minIsolation: the stronger of the two", () => {
    expect(merged({ minIsolation: "gvisor", minSecretProtection: "sealed" }, { minIsolation: "container", minSecretProtection: "brokered" })).toMatchObject({
      minIsolation: "gvisor",
      minSecretProtection: "sealed",
    });
    expect(merged({ minIsolation: "gvisor", minSecretProtection: "brokered" }, { minIsolation: "microvm", minSecretProtection: "native" })).toMatchObject({
      minIsolation: "microvm",
      minSecretProtection: "native",
    });
    expect(merged({}, { minIsolation: "vm" }).minIsolation).toBe("vm");
  });

  it("network: the request may only narrow", () => {
    const e = { network: { mode: "limited" as const, allow: ["*.example.com", "10.0.0.0/8"], deny: ["bad.example.com"] } };
    expect(merged(e, {}).network).toEqual(e.network);
    // Narrower: kept, with the environment's deny list.
    expect(merged(e, { network: { mode: "limited", allow: ["api.example.com", "10.1.2.0/24"] } }).network).toEqual({
      mode: "limited",
      allow: ["api.example.com", "10.1.2.0/24"],
      deny: ["bad.example.com"],
    });
    expect(merged(e, { network: { mode: "none" } }).network).toMatchObject({ mode: "none" });
    expect(refused(e, { network: { mode: "open" } })).toMatch(/network: mode "open" is wider than the environment's "limited"; widening is an edit/);
    expect(refused(e, { network: { mode: "limited", allow: ["example.com"] } })).toMatch(/"example\.com" isn't allowed by the environment/);
    // No environment network: the request's own policy.
    expect(merged({}, { network: { mode: "limited", allow: ["x.example.com"] } }).network).toEqual({ mode: "limited", allow: ["x.example.com"] });
  });

  it("providers: the intersection, in the environment's order; empty is invalid with both lists", () => {
    expect(merged({ providers: ["e2b", "daytona", "modal"] }, { providers: ["modal", "e2b"] }).providers).toEqual(["e2b", "modal"]);
    expect(merged({ providers: ["e2b"] }, {}).providers).toEqual(["e2b"]);
    expect(merged({}, { providers: ["modal"] }).providers).toEqual(["modal"]);
    expect(refused({ providers: ["e2b", "daytona"] }, { providers: ["modal"] })).toMatch(/environment's list \(e2b, daytona\) and the request's \(modal\)/);
    expect(refused({ providers: ["e2b", "daytona"], locked: ["providers"] }, { providers: ["e2b"] })).toMatch(/providers is locked/);
  });

  it("exclude, avoid: a union", () => {
    expect(merged({ exclude: ["docker"], avoid: ["fly"] }, { exclude: ["koyeb", "docker"], avoid: ["e2b"] })).toMatchObject({ exclude: ["docker", "koyeb"], avoid: ["fly", "e2b"] });
  });

  it("prefer: the request's first, then the environment's", () => {
    expect(merged({ prefer: ["e2b", "daytona"] }, { prefer: ["modal", "e2b"] }).prefer).toEqual(["modal", "e2b", "daytona"]);
  });

  it("needs: a union", () => {
    expect(merged({ needs: ["ports"] }, { needs: ["gpu", "ports"] }).needs).toEqual(["ports", "gpu"]);
  });

  it("metadata: merged, the request wins", () => {
    expect(merged({ metadata: { team: "a", tier: "1" } }, { metadata: { tier: "2" } }).metadata).toEqual({ team: "a", tier: "2" });
  });

  it("repos, files, setup: the environment's only; a request carrying them is invalid", () => {
    const e = { repos: [{ url: "https://github.com/acme/app" }], files: { "a.txt": { content: "a" } }, setup: { script: "true" } };
    const { spec, applied } = mergeEnvironment(env(e), { environment: "py" });
    expect(spec).not.toHaveProperty("repos");
    expect(applied).toMatchObject({ name: "py", repos: e.repos, files: e.files, setup: e.setup, ref: `py@${applied.hash}` });
    for (const f of ["repos", "files", "setup"]) {
      expect(refused(e, { [f]: [] } as SandboxSpec)).toMatch(new RegExp(`${f} is the environment's own`));
    }
  });

  it("the merged spec names no environment: the rest of the router sees an ordinary request", () => {
    expect(merged({ cpu: 1 }, {})).not.toHaveProperty("environment");
  });
});

describe("narrows", () => {
  const lim = (allow: string[], extra: object = {}) => ({ mode: "limited" as const, allow, ...extra });
  it("modes go open → limited → none, never back", () => {
    expect(narrows({ mode: "open" }, lim(["a.example.com"]))).toBeUndefined();
    expect(narrows({ mode: "open" }, { mode: "none" })).toBeUndefined();
    expect(narrows(lim([]), { mode: "none" })).toBeUndefined();
    expect(narrows({ mode: "none" }, lim([]))).toMatch(/wider/);
    expect(narrows(lim([]), { mode: "open" })).toMatch(/wider/);
  });
  it("hosts, wildcards (any depth, not the apex), ports, CIDRs", () => {
    expect(narrows(lim(["*.example.com"]), lim(["a.b.example.com", "*.c.example.com"]))).toBeUndefined();
    expect(narrows(lim(["*.example.com"]), lim(["example.com"]))).toMatch(/example\.com/);
    expect(narrows(lim(["example.com"]), lim(["example.com:443"]))).toBeUndefined();
    expect(narrows(lim(["example.com"]), lim(["example.com:8443"]))).toMatch(/8443/);
    expect(narrows(lim(["example.com:8443"]), lim(["example.com"]))).toMatch(/isn't allowed/);
    expect(narrows(lim(["10.0.0.0/8"]), lim(["10.2.3.4", "10.2.0.0/16"]))).toBeUndefined();
    expect(narrows(lim(["10.0.0.0/16"]), lim(["10.0.0.0/8"]))).toMatch(/10\.0\.0\.0\/8/);
    expect(narrows(lim(["2001:db8::/32"]), lim(["[2001:db8::1]", "2001:db8:1::/48"]))).toBeUndefined();
    expect(narrows(lim(["2001:db8::/32"]), lim(["2001:db9::1"]))).toMatch(/isn't allowed/);
  });
  it("presets by their hosts, minEnforcement no weaker, DNS not turned on", () => {
    expect(narrows(lim([], { presets: ["npm", "pypi"] }), lim([], { presets: ["npm"] }))).toBeUndefined();
    expect(narrows(lim([], { presets: ["npm"] }), lim([], { presets: ["github"] }))).toMatch(/"github\.com" isn't allowed by the environment/);
    // A preset whose hosts the environment allows by hand narrows; one host of a preset does too.
    expect(narrows(lim(["pypi.org", "files.pythonhosted.org", "*.pythonhosted.org"]), lim([], { presets: ["pypi"] }))).toBeUndefined();
    expect(narrows(lim([], { presets: ["pypi"] }), lim(["files.pythonhosted.org"]))).toBeUndefined();
    expect(narrows(lim([], { presets: ["pypi"] }), lim([], { presets: ["nope"] }))).toMatch(/unknown network preset "nope"/);
    expect(narrows(lim([], { minEnforcement: "provider" }), lim([], { minEnforcement: "router" }))).toMatch(/weaker/);
    expect(narrows(lim([]), lim([], { minEnforcement: "advisory" }))).toMatch(/weaker/);
    expect(narrows(lim([], { dns: false }), lim([], { dns: true }))).toMatch(/DNS/);
  });
});

describe("network entries", () => {
  const p = (s: string) => parseNetworkEntry(s) as NetworkEntry;
  it("parses every form and refuses the rest", () => {
    expect(p("Example.com")).toEqual({ kind: "host", host: "example.com" });
    expect(p("*.example.com")).toEqual({ kind: "wildcard", suffix: "example.com" });
    expect(p("example.com:8443")).toEqual({ kind: "host", host: "example.com", port: 8443 });
    expect(p("203.0.113.7")).toMatchObject({ kind: "ipv4" });
    expect(p("203.0.113.9/24")).toMatchObject({ kind: "cidr4", bits: 24, addr: (203 * 2 ** 24 + 113 * 256) >>> 0 });
    expect(p("[2001:db8::1]:443")).toMatchObject({ kind: "ipv6", port: 443 });
    expect(p("::ffff:1.2.3.4")).toMatchObject({ kind: "ipv6" });
    for (const bad of ["*", "https://example.com", "example.com/path", "a.*.com", "localhost", "1.2.3.256", "example.com:0", "10.0.0.0/33"]) {
      expect(typeof parseNetworkEntry(bad), bad).toBe("string");
    }
  });
  it("covers", () => {
    expect(covers(p("*.example.com"), p("*.a.example.com"))).toBe(true);
    expect(covers(p("*.a.example.com"), p("*.example.com"))).toBe(false);
    expect(covers(p("10.0.0.0/8"), p("10.0.0.1:22"))).toBe(true);
    expect(covers(p("10.0.0.1"), p("10.0.0.0/32"))).toBe(false);
  });
});
