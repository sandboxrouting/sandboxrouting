// Phase 0 of docs/environments-plan.md: docs/environments-providers.json holds one research record per
// built-in adapter, in the shape section 15 describes. This keeps it in step with the adapter list and
// keeps every enum value one the plan's code can read.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { builtinProviders } from "../src/providers/index.js";

type Rec = Record<string, unknown> & { id: string };
const records = JSON.parse(readFileSync(new URL("../docs/environments-providers.json", import.meta.url), "utf8")) as Rec[];
const markdown = readFileSync(new URL("../docs/environments-providers.md", import.meta.url), "utf8");

const isBoolOrNull = (v: unknown) => v === null || typeof v === "boolean";
const isStrOrNull = (v: unknown) => v === null || typeof v === "string";
const obj = (v: unknown) => v as Record<string, unknown>;

const CONTROL = ["none", "toggle", "allowlist", "force-proxy", "unknown"];
const MATCH = ["host", "wildcard", "ip", "ipv6", "cidr4", "cidr6", "port"];
const SET_AT = ["create", "after-create", "template", "account", "none", "unknown"];
const DNS = ["allowed", "blocked", "configurable", "filtered", null];
const ENFORCED = ["outside", "inside", "unknown", null];
const DEPTH = ["one", "any", null];
const ENV_VIA = ["create-body", "env-file", "per-exec", "dropped"];
const MECHANISM = ["snapshot-from-box", "template-from-recipe", "image", "none", "unknown"];
const ROOT_HOW = ["default-root", "user-root", "sudo", null];
const DETACHED = ["ok", "fail", "unknown"];
const CONFIDENCE = ["high", "medium", "low"];
const TOOLS = ["bash", "curl", "git", "tar", "gzip", "python3"];

describe("docs/environments-providers.json", () => {
  it("has exactly one record per built-in adapter", () => {
    const ids = records.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual(builtinProviders().map((p) => p.info.id).sort());
  });

  it("names each adapter's own file and customImage capability", () => {
    const byId = new Map(builtinProviders().map((p) => [p.info.id, p]));
    for (const r of records) {
      expect(r["adapter"], r.id).toBe(`src/providers/${r.id}.ts`);
      expect(r["customImage"], r.id).toBe(byId.get(r.id)!.info.capabilities.includes("customImage"));
    }
  });

  it("gives every record the section 15 fields with allowed values", () => {
    for (const r of records) {
      const at = (field: string) => `${r.id}.${field}`;
      expect(typeof r["name"], at("name")).toBe("string");

      const e = obj(r["egress"]);
      expect(CONTROL, at("egress.control")).toContain(e["control"]);
      expect(Array.isArray(e["match"]), at("egress.match")).toBe(true);
      for (const m of e["match"] as unknown[]) expect(MATCH, at("egress.match")).toContain(m);
      expect(isBoolOrNull(e["singleHost"]), at("egress.singleHost")).toBe(true);
      expect(e["hostnames"], at("egress.hostnames")).toBe((e["match"] as string[]).includes("host"));
      const hp = e["hostPorts"];
      expect(hp === null || hp === "any" || hp === "configurable" || (Array.isArray(hp) && hp.every((p) => Number.isInteger(p))), at("egress.hostPorts")).toBe(true);
      expect(e["maxEntries"] === null || (Number.isInteger(e["maxEntries"]) && (e["maxEntries"] as number) > 0), at("egress.maxEntries")).toBe(true);
      if (e["wildcard"] !== null) {
        expect((e["match"] as string[]).includes("wildcard"), at("egress.wildcard")).toBe(true);
        expect(isBoolOrNull(obj(e["wildcard"])["apex"]), at("egress.wildcard.apex")).toBe(true);
        expect(DEPTH, at("egress.wildcard.depth")).toContain(obj(e["wildcard"])["depth"]);
      } else {
        expect((e["match"] as string[]).includes("wildcard"), at("egress.wildcard")).toBe(false);
      }
      expect(isBoolOrNull(e["denylist"]), at("egress.denylist")).toBe(true);
      expect(isBoolOrNull(e["none"]), at("egress.none")).toBe(true);
      expect(SET_AT, at("egress.setAt")).toContain(e["setAt"]);
      const live = obj(e["liveUpdate"]);
      expect(isBoolOrNull(live["supported"]), at("egress.liveUpdate.supported")).toBe(true);
      expect(isStrOrNull(live["api"]), at("egress.liveUpdate.api")).toBe(true);
      expect(DNS, at("egress.dnsWithAllowlist")).toContain(e["dnsWithAllowlist"]);
      expect(ENFORCED, at("egress.enforced")).toContain(e["enforced"]);
      expect(isStrOrNull(e["planRequirement"]), at("egress.planRequirement")).toBe(true);
      // A provider with no egress control can't be said to block everything or to update a policy.
      if (e["control"] === "none") {
        expect(e["none"], at("egress.none")).toBe(false);
        expect(live["supported"], at("egress.liveUpdate")).toBe(false);
      }

      const env = obj(r["envAtCreate"]);
      expect(isBoolOrNull(env["supported"]), at("envAtCreate.supported")).toBe(true);
      expect(ENV_VIA, at("envAtCreate.adapter")).toContain(env["adapter"]);
      expect(isStrOrNull(env["limits"]), at("envAtCreate.limits")).toBe(true);

      const p = obj(r["prepare"]);
      expect(MECHANISM, at("prepare.mechanism")).toContain(p["mechanism"]);
      for (const m of p["also"] as unknown[]) expect(MECHANISM, at("prepare.also")).toContain(m);
      for (const k of ["api", "buildTime", "startTime", "expiry", "storagePrice", "limits"]) expect(isStrOrNull(p[k]), at(`prepare.${k}`)).toBe(true);
      expect(isBoolOrNull(p["keepsMemory"]), at("prepare.keepsMemory")).toBe(true);

      const pull = obj(r["privateImagePull"]);
      expect(isBoolOrNull(pull["supported"]), at("privateImagePull.supported")).toBe(true);
      expect(isStrOrNull(pull["how"]), at("privateImagePull.how")).toBe(true);

      const root = obj(r["rootExec"]);
      expect(isBoolOrNull(root["supported"]), at("rootExec.supported")).toBe(true);
      expect(ROOT_HOW, at("rootExec.how")).toContain(root["how"]);

      const det = obj(r["detached"]);
      expect(DETACHED, at("detached.result")).toContain(det["result"]);
      expect(typeof det["source"], at("detached.source")).toBe("string");

      const tools = obj(r["defaultImageTools"]);
      expect(isStrOrNull(tools["image"]), at("defaultImageTools.image")).toBe(true);
      for (const t of TOOLS) expect(isBoolOrNull(tools[t]), at(`defaultImageTools.${t}`)).toBe(true);

      expect(typeof obj(r["filesApi"])["native"], at("filesApi.native")).toBe("boolean");
      expect(CONFIDENCE, at("confidence")).toContain(r["confidence"]);
      expect(Array.isArray(r["sources"]), at("sources")).toBe(true);
      for (const s of r["sources"] as unknown[]) expect(String(s), at("sources")).toMatch(/^https:\/\//);
      expect(isStrOrNull(r["notes"]), at("notes")).toBe(true);
    }
  });

  it("dates every record", () => {
    for (const r of records) {
      expect(r["checked"], r.id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(String(r["checked"]))), r.id).toBe(false);
    }
  });

  it("agrees with the adapters on files and env", () => {
    const byId = new Map(builtinProviders().map((p) => [p.info.id, p]));
    for (const r of records) {
      const adapter = byId.get(r.id)!;
      expect(obj(r["filesApi"])["native"], r.id).toBe(typeof adapter.writeFile === "function");
      const src = readFileSync(new URL(`../${String(r["adapter"])}`, import.meta.url), "utf8");
      // An adapter that writes env to a file uses the shared env-file helpers; one said to drop env never reads spec.env.
      const via = obj(r["envAtCreate"])["adapter"];
      if (via === "env-file") expect(src, r.id).toMatch(/ENV_FILE|zprofile/);
      if (via === "dropped") expect(src, r.id).not.toMatch(/spec\.env\b/);
      // …and is declared so, so the router replays the variables on every command instead.
      expect(adapter.info.envAtCreate === false, `${r.id} envAtCreate`).toBe(via === "dropped");
    }
  });

  it("has a section per provider in the summary page", () => {
    for (const r of records) expect(markdown, r.id).toContain(`\n### ${r.id}\n`);
  });
});
