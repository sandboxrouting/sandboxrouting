// The editor's form is lossless: any stored definition, loaded into the form and saved with no
// edits, comes back exactly as it was (no field dropped, none added, no spurious new version). Many
// definitions, generated from a seed, over every field the form shows and the ones it keeps.
import { describe, expect, it } from "vitest";
import { formFromSpec, specFromForm, widening, type Spec } from "@/lib/environment-form";
import { environmentStoredSchema } from "../../src/core/environments/schema";
import { widenings } from "../../src/core/environments/diff";

/** mulberry32: a small seeded generator, so a failure names the seed that makes it. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  const maybe = (p = 0.5) => next() < p;
  const some = <T>(xs: readonly T[], max = xs.length) => [...new Set(Array.from({ length: int(0, max) }, () => pick(xs)))];
  return { int, pick, maybe, some };
}

const HOSTS = ["pypi.org", "*.example.com", "api.openai.com", "example.com:8443", "203.0.113.0/24", "[2001:db8::1]", "10.0.0.0/8", "files.example"];
const PRESETS = ["npm", "pypi", "github", "llm-apis"];
const MODES = ["open", "limited", "none"] as const;
const ENFORCEMENTS = ["provider", "router", "advisory"] as const;
const PROVIDERS = ["e2b", "modal", "docker", "daytona", "vercel"];

function network(r: ReturnType<typeof rng>): Spec {
  const mode = r.pick(MODES);
  const n: Spec = { mode };
  if (mode === "limited") {
    if (r.maybe()) n["allow"] = r.some(HOSTS, 4);
    if (r.maybe()) n["presets"] = r.some(PRESETS, 3);
  }
  if (r.maybe(0.3)) n["deny"] = r.some(HOSTS, 2);
  if (r.maybe(0.4)) n["minEnforcement"] = r.pick(ENFORCEMENTS);
  if (r.maybe(0.3)) n["dns"] = r.maybe();
  for (const k of ["allow", "presets", "deny"]) if (Array.isArray(n[k]) && (n[k] as unknown[]).length === 0) delete n[k];
  return n;
}

function definition(seed: number): Spec {
  const r = rng(seed);
  const s: Spec = { name: "gen" };
  if (r.maybe()) s["description"] = r.pick(["Python CI", "web app", "the deploy box"]);
  if (r.maybe()) s["image"] = r.pick(["python:3.12-slim", "node:22", "ubuntu:24.04"]);
  if (r.maybe(0.3)) s["template"] = Object.fromEntries(r.some(PROVIDERS, 2).concat("e2b").map((p) => [p, `${p}-base`]));
  if (r.maybe()) s["cpu"] = r.pick([0.5, 1, 2, 4]);
  if (r.maybe()) s["memoryMiB"] = r.pick([512, 2048, 4096]);
  if (r.maybe()) s["maxTimeoutSec"] = r.pick([3600, 7200]);
  if (r.maybe()) s["timeoutSec"] = r.pick([60, 600, 3600]);
  if (r.maybe(0.3)) s["execTimeoutSec"] = r.pick([1.5, 30, 300]);
  const env: Record<string, string> = {};
  if (r.maybe()) env["PYTHONUNBUFFERED"] = "1";
  if (r.maybe()) env["HF_TOKEN"] = "op://Sandbox/HF/read-token";
  if (r.maybe(0.3)) env["EMPTY"] = "";
  if (Object.keys(env).length) s["env"] = env;
  if (r.maybe(0.2)) s["envFrom"] = [{ onepassword: { environment: "env-123" } }];
  const secrets: Record<string, Spec> = {};
  if (r.maybe()) secrets["OPENAI_API_KEY"] = { ref: "op://Sandbox/OpenAI/credential", preset: "openai", ...(r.maybe(0.3) ? { header: "Authorization" } : {}) };
  if (r.maybe()) secrets["GH_TOKEN"] = { ref: "op://Sandbox/GitHub/token", ...(r.maybe() ? { preset: "github" } : { hosts: r.some(["api.github.com", "*.githubusercontent.com"], 2).concat("codeload.github.com") }) };
  if (Object.keys(secrets).length) s["secrets"] = secrets;
  if (r.maybe(0.3)) s["minSecretProtection"] = r.pick(["injected", "brokered", "sealed", "native"]);
  if (r.maybe(0.8)) s["network"] = network(r);
  if (r.maybe(0.6)) {
    const repos: Spec[] = [];
    const url = r.pick(["https://github.com/acme/app", "https://github.com/acme/lib.git"]);
    repos.push({ url, ...(r.maybe() ? { ref: "main" } : {}), ...(r.maybe() ? { path: "one" } : {}), ...(r.maybe() ? { depth: r.int(0, 3) } : {}), ...(r.maybe() ? { bake: r.maybe() } : {}), ...(r.maybe(0.3) ? { via: r.pick(["archive", "git"]) } : {}), ...(secrets["GH_TOKEN"] && r.maybe() ? { auth: { secret: "GH_TOKEN" } } : {}) });
    // The same URL again elsewhere, with fields of its own.
    if (r.maybe()) repos.push({ url, path: "two", ...(r.maybe() ? { depth: r.int(0, 3) } : {}), ...(r.maybe() ? { bake: r.maybe() } : {}) });
    s["repos"] = repos;
  }
  if (r.maybe(0.6)) {
    const files: Record<string, Spec> = {};
    for (const path of r.some([".bashrc", "bin/tool", ".pip/pip.conf", "/etc/motd"], 3)) {
      const f: Spec = { content: r.pick(["x", "", "AAEC", "[global]\n"]) };
      if (r.maybe(0.4)) f["encoding"] = r.pick(["utf8", "base64"]);
      if (r.maybe(0.5)) f["mode"] = r.pick([0, 0o4, 0o44, 0o600, 0o644, 0o755, 0o4755, 0o7777]);
      files[path] = f;
    }
    if (Object.keys(files).length) s["files"] = files;
  }
  if (r.maybe(0.7)) {
    const setup: Spec = {};
    if (r.maybe(0.8)) setup["script"] = r.pick(["pip install -r requirements.txt", "npm ci\n"]);
    if (r.maybe(0.4)) setup["asRoot"] = r.maybe();
    if (r.maybe(0.3)) setup["cwd"] = "app";
    if (r.maybe(0.3)) setup["timeoutSec"] = r.pick([60, 900]);
    if (r.maybe(0.4)) setup["ready"] = { command: "curl -fs localhost:8000", ...(r.maybe() ? { timeoutSec: 30 } : {}), ...(r.maybe() ? { intervalSec: 2 } : {}) };
    if (r.maybe(0.3)) setup["network"] = network(r);
    if (r.maybe(0.2)) setup["cacheable"] = r.maybe();
    if (Object.keys(setup).length) s["setup"] = setup;
  }
  if (r.maybe(0.4)) s["minIsolation"] = r.pick(["container", "gvisor", "microvm", "vm"]);
  if (r.maybe(0.4)) s["providers"] = r.some(PROVIDERS, 3).concat("e2b").filter((p, i, a) => a.indexOf(p) === i);
  if (r.maybe(0.3)) s["exclude"] = ["docker"];
  if (r.maybe(0.3)) s["metadata"] = { team: "ml" };
  if (r.maybe(0.3)) s["locked"] = r.some(["image", "env", "providers", "cpu"], 3).concat("image").filter((p, i, a) => a.indexOf(p) === i);
  return s;
}

describe("the form round-trips any definition", () => {
  const seeds = Array.from({ length: 400 }, (_, i) => i + 1);
  it.each(seeds)("seed %i: loaded and saved unedited, it is the same definition", (seed) => {
    const spec = definition(seed);
    const valid = environmentStoredSchema.safeParse(spec);
    if (!valid.success) throw new Error(`seed ${seed} made an invalid definition: ${valid.error.message}`);
    const out = specFromForm(spec, formFromSpec(spec));
    expect(out).toEqual({ ok: true, spec });
  });

  // The cases the review found, named.
  const cases: [string, Spec][] = [
    ["none with a minimum enforcement", { name: "x", network: { mode: "none", minEnforcement: "provider" } }],
    ["open with refusals and a minimum enforcement", { name: "x", network: { mode: "open", deny: ["10.0.0.0/8"], minEnforcement: "provider" } }],
    ["none with refusals", { name: "x", network: { mode: "none", deny: ["10.0.0.0/8"] } }],
    ["an explicit open policy", { name: "x", network: { mode: "open" } }],
    ["limited, DNS on explicitly", { name: "x", network: { mode: "limited", allow: ["pypi.org"], dns: true } }],
    ["none, DNS off", { name: "x", network: { mode: "none", dns: false } }],
    ["setup as root explicitly", { name: "x", setup: { script: "echo", asRoot: true } }],
    ["file mode 0", { name: "x", files: { a: { content: "x", mode: 0 } } }],
    ["file mode 04", { name: "x", files: { a: { content: "x", mode: 0o4 } } }],
    ["explicit utf8", { name: "x", files: { a: { content: "x", encoding: "utf8" } } }],
    ["two repositories with the same URL", { name: "x", repos: [{ url: "https://github.com/a/b", path: "one", depth: 1 }, { url: "https://github.com/a/b", path: "two" }] }],
  ];
  it.each(cases)("%s", (_what, spec) => {
    expect(environmentStoredSchema.safeParse(spec).success).toBe(true);
    expect(specFromForm(spec, formFromSpec(spec))).toEqual({ ok: true, spec });
  });

  it("keeps a repository's own fields when an earlier row is removed", () => {
    const spec: Spec = { name: "x", repos: [{ url: "https://github.com/a/b", path: "one", depth: 1 }, { url: "https://github.com/a/b", path: "two", bake: true }] };
    const form = formFromSpec(spec);
    form.repos = form.repos.slice(1);
    expect(specFromForm(spec, form)).toEqual({ ok: true, spec: { name: "x", repos: [{ url: "https://github.com/a/b", path: "two", bake: true }] } });
  });

  it("drops a field the form hides once the person changes the mode", () => {
    const spec: Spec = { name: "x", network: { mode: "limited", allow: ["pypi.org"], dns: false, minEnforcement: "provider" } };
    const form = formFromSpec(spec);
    form.network = { ...form.network, mode: "none", allow: "" };
    expect(specFromForm(spec, form)).toEqual({ ok: true, spec: { name: "x", network: { mode: "none", minEnforcement: "provider" } } });
  });

  it("the dashboard's widening summary is the router's, on what the form saves", () => {
    for (const seed of seeds.slice(0, 100)) {
      const a = definition(seed);
      const b = definition(seed + 1000);
      expect(widening(a, b)).toEqual(widenings(a as never, b as never));
      expect(widening(undefined, b)).toEqual(widenings(undefined, b as never));
    }
  });
});
