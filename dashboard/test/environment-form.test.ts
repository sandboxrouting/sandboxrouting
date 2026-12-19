// The environment editor's form: it reads a definition, writes its fields back into the definition
// as loaded (keeping what it doesn't show), says what's wrong next to each field, and the save
// dialog's widening summary is the router's own (src/core/environments/widen.ts).
import { describe, expect, it } from "vitest";
import { destinationProblem, emptyForm, errorFor, errorsUnder, formFromSpec, parseGlobs, specFromForm, specChanges, widening, type Spec } from "@/lib/environment-form";

const base: Spec = {
  name: "python-ci",
  description: "Python 3.12",
  image: "python:3.12-slim",
  template: { e2b: "python-ci-base" },
  cpu: 2,
  memoryMiB: 4096,
  timeoutSec: 3600,
  maxTimeoutSec: 22500,
  env: { PYTHONUNBUFFERED: "1", HF_TOKEN: "op://Sandbox/HF/read-token" },
  envFrom: [{ onepassword: { environment: "env-123" } }],
  secrets: { OPENAI_API_KEY: { ref: "op://Sandbox/OpenAI/credential", preset: "openai", header: "Authorization" } },
  network: { mode: "limited", presets: ["pypi", "github"], allow: ["api.openai.com", "*.huggingface.co"], minEnforcement: "router" },
  repos: [{ url: "https://github.com/acme/app", ref: "main", path: "app", depth: 0, auth: { secret: "OPENAI_API_KEY" } }],
  files: { ".pip/pip.conf": { content: "[global]\n", mode: 0o644 }, "bin/tool": { content: "AAEC", encoding: "base64" } },
  setup: { script: "pip install -r requirements.txt", ready: { command: "python -c 'import app'", intervalSec: 2 }, network: { mode: "open" }, cacheable: false },
  minIsolation: "gvisor",
  exclude: ["docker"],
  metadata: { team: "ml" },
  locked: ["image"],
};

describe("environment form", () => {
  it("round-trips a definition: what it shows and what it doesn't come back as they were", () => {
    const form = formFromSpec(base);
    expect(form).toMatchObject({
      image: "python:3.12-slim",
      templates: [{ provider: "e2b", ref: "python-ci-base" }],
      cpu: "2",
      network: { mode: "limited", presets: ["pypi", "github"], allow: "api.openai.com\n*.huggingface.co", minEnforcement: "router", dns: true },
      files: [
        { path: ".pip/pip.conf", content: "[global]\n", mode: "0644", base64: false },
        { path: "bin/tool", content: "AAEC", mode: "", base64: true },
      ],
      setup: { asRoot: true, ready: "python -c 'import app'" },
      exclude: "docker",
    });
    const out = specFromForm(base, form);
    expect(out).toEqual({ ok: true, spec: base });
  });

  it("writes edits in, drops what the form clears, and doesn't change the loaded definition", () => {
    const form = formFromSpec(base);
    form.cpu = "";
    form.env = [...form.env, { key: "EXTRA", value: "x" }];
    form.network = { ...form.network, mode: "open", presets: [], allow: "", minEnforcement: "" };
    form.setup = { ...form.setup, ready: "", asRoot: false };
    form.templates = [];
    const out = specFromForm(base, form);
    if (!out.ok) throw new Error(JSON.stringify(out.errors));
    expect(out.spec["cpu"]).toBeUndefined();
    expect(out.spec["template"]).toBeUndefined();
    expect(out.spec["network"]).toBeUndefined();
    expect(out.spec["env"]).toEqual({ PYTHONUNBUFFERED: "1", HF_TOKEN: "op://Sandbox/HF/read-token", EXTRA: "x" });
    expect(out.spec["setup"]).toEqual({ script: "pip install -r requirements.txt", asRoot: false, network: { mode: "open" }, cacheable: false });
    expect(out.spec["envFrom"]).toEqual(base["envFrom"]);
    expect((base["setup"] as Spec)["ready"]).toBeDefined();
    expect(specFromForm({}, emptyForm())).toEqual({ ok: true, spec: {} });
  });

  it("says what's wrong next to each field, network entries one by one", () => {
    const form = formFromSpec(base);
    form.cpu = "lots";
    form.timeoutSec = "99999";
    form.env = [{ key: "1BAD", value: "x" }, { key: "OK", value: "op://only-vault" }];
    form.secrets = [{ name: "OPENAI_API_KEY", ref: "sk-live-123", preset: "", hosts: "" }];
    form.network = { ...form.network, allow: "pypi.org\nhttps://evil.example/path\n*\n10.0.0.0/33" };
    form.repos = [{ url: "https://user:pw@github.com/a/b", ref: "--upload-pack", path: "", via: "", auth: "NOPE" }];
    form.files = [{ path: "x", content: "", mode: "999", base64: false }];
    form.providers = "e2b, Bad Id";
    const out = specFromForm(base, form);
    if (out.ok) throw new Error("expected errors");
    const e = out.errors;
    expect(errorFor(e, "cpu")).toMatch(/number/);
    expect(errorFor(e, "timeoutSec")).toMatch(/22500/);
    expect(errorFor(e, "env.0.key")).toMatch(/variable/);
    expect(errorFor(e, "env.1.value")).toMatch(/op:\/\//);
    expect(errorFor(e, "secrets.0.ref")).toMatch(/never values/);
    expect(errorFor(e, "secrets.0.preset")).toBeDefined();
    expect(errorsUnder(e, "network.allow").map((x) => x.field)).toEqual(["network.allow.1", "network.allow.2", "network.allow.3"]);
    expect(errorFor(e, "network.allow.2")).toMatch(/open/);
    expect(errorFor(e, "repos.0.url")).toMatch(/credentials/);
    expect(errorFor(e, "repos.0.ref")).toBeDefined();
    expect(errorFor(e, "repos.0.auth")).toMatch(/NOPE/);
    expect(errorFor(e, "files.0.mode")).toMatch(/octal/);
    expect(errorFor(e, "providers")).toMatch(/Bad Id/);
  });

  it("refuses hosts outside limited, and a key both a variable and a secret", () => {
    const form = emptyForm();
    form.network.allow = "pypi.org";
    form.env = [{ key: "K", value: "1" }];
    form.secrets = [{ name: "K", ref: "op://a/b/c", preset: "openai", hosts: "" }];
    const out = specFromForm({}, form);
    if (out.ok) throw new Error("expected errors");
    expect(errorFor(out.errors, "network.mode")).toBeDefined();
    expect(errorFor(out.errors, "secrets.0.name")).toMatch(/once/);
  });

  it("checks destinations with the router's own parser", () => {
    expect(destinationProblem("example.com")).toBeUndefined();
    expect(destinationProblem("*.example.com:8443")).toBeUndefined();
    expect(destinationProblem("[2001:db8::1]")).toBeUndefined();
    expect(destinationProblem("203.0.113.0/24")).toBeUndefined();
    expect(destinationProblem("ex*mple.com")).toMatch(/first label/);
    expect(destinationProblem("example.com:99999")).toMatch(/port/);
  });

  it("reads a router key's allow list", () => {
    expect(parseGlobs("py-*, node-ci  *")).toEqual({ ok: true, globs: ["py-*", "node-ci", "*"] });
    expect(parseGlobs("")).toEqual({ ok: true, globs: [] });
    expect(parseGlobs("Py_CI")).toMatchObject({ ok: false });
  });
});

describe("what a save widens", () => {
  it("lists what the new version allows that the old one didn't, and nothing for a narrowing", () => {
    const form = formFromSpec(base);
    form.network = { ...form.network, allow: `${form.network.allow}\nevil.example`, minEnforcement: "advisory" };
    form.minIsolation = "container";
    const out = specFromForm(base, form);
    if (!out.ok) throw new Error("errors");
    expect(widening(base, out.spec)).toEqual([
      "network may reach evil.example",
      "network may be advisory only (nothing stops code that ignores the proxy)",
      "isolation floor lowered from gvisor to container",
    ]);
    const narrower = formFromSpec(base);
    narrower.network = { ...narrower.network, mode: "none", presets: [], allow: "" };
    const n = specFromForm(base, narrower);
    if (!n.ok) throw new Error("errors");
    expect(widening(base, n.spec)).toEqual([]);
  });

  it("diffs two versions by field, for the conflict and history views", () => {
    expect(specChanges({ cpu: 2, env: { A: "1" } }, { cpu: 4, env: { A: "1", B: "2" } })).toEqual([
      { path: "cpu", before: 2, after: 4 },
      { path: "env.B", after: "2" },
    ]);
  });
});
