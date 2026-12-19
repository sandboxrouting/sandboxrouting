// The one widening summary (src/core/environments/widen.ts): what a newer version of an environment
// lets a box do that the older one didn't. Every surface shows this list (the CLI, MCP, REST
// promote, back's history and the dashboard's save dialog), so each row here is a change a person
// must see before it lands, or a narrowing that must say nothing.
import { describe, expect, it } from "vitest";
import { widenings } from "../src/core/environments/diff.js";
import * as shared from "../src/core/environments/widen.js";
import { widenings as backWidenings } from "../back/src/router.js";
import { ISOLATION_STRENGTH, SECRET_PROTECTION_STRENGTH } from "../src/core/types.js";
import { NETWORK_ENFORCEMENT_STRENGTH, NETWORK_MODE_WIDTH } from "../src/core/environments/types.js";

type Spec = Record<string, unknown>;
const e = (fields: Spec = {}): Spec => ({ name: "e", ...fields });
const limited = (fields: Spec = {}) => ({ mode: "limited", allow: ["pypi.org"], ...fields });

// [what changes, before, after, every sentence expected]
const widens: [string, Spec, Spec, string[]][] = [
  ["network none → limited lists what it may reach", e({ network: { mode: "none" } }), e({ network: limited() }), ['network goes from "none" to "limited"', "network may reach pypi.org", "network may use any DNS resolver"]],
  ["network limited → open", e({ network: limited() }), e({ network: { mode: "open" } }), ["network is open: any host"]],
  ["a host not covered before", e({ network: limited() }), e({ network: limited({ allow: ["pypi.org", "evil.example"] }) }), ["network may reach evil.example"]],
  ["a host a wildcard already covered is no widening, a wider wildcard is", e({ network: limited({ allow: ["*.example.com"] }) }), e({ network: limited({ allow: ["api.example.com", "*.test"] }) }), ["network may reach *.test"]],
  ["a preset", e({ network: limited() }), e({ network: limited({ presets: ["npm"] }) }), ["network may reach the hosts of preset npm"]],
  ["DNS turned on (dns false → default)", e({ network: limited({ dns: false }) }), e({ network: limited() }), ["network may use any DNS resolver"]],
  ["a refused host dropped", e({ network: limited({ deny: ["10.0.0.0/8"] }) }), e({ network: limited() }), ["network no longer refuses 10.0.0.0/8"]],
  ["a refused host dropped from an open network", e({ network: { mode: "open", deny: ["10.0.0.0/8"] } }), e(), ["network no longer refuses 10.0.0.0/8"]],
  ["weaker enforcement in limited", e({ network: limited() }), e({ network: limited({ minEnforcement: "advisory" }) }), ["network may be advisory only (nothing stops code that ignores the proxy)"]],
  ["weaker enforcement in none", e({ network: { mode: "none", minEnforcement: "provider" } }), e({ network: { mode: "none" } }), ["network may be enforced by the router's proxy, not only by the provider"]],
  ["weaker enforcement of an open network's refusals", e({ network: { mode: "open", deny: ["a.example"], minEnforcement: "provider" } }), e({ network: { mode: "open", deny: ["a.example"] } }), ["network may be enforced by the router's proxy, not only by the provider"]],
  ["setup.network added, wider than the runtime network", e({ network: { mode: "none" }, setup: { script: "x" } }), e({ network: { mode: "none" }, setup: { script: "x", network: { mode: "open" } } }), ["setup network is open: any host"]],
  ["setup.network widened", e({ setup: { script: "x", network: limited() } }), e({ setup: { script: "x", network: limited({ allow: ["pypi.org", "files.example"] }) } }), ["setup network may reach files.example"]],
  ["setup.network removed: setup runs with the runtime network", e({ network: { mode: "open" }, setup: { script: "x", network: { mode: "none" } } }), e({ network: { mode: "open" }, setup: { script: "x" } }), ["setup network is open: any host"]],
  ["setup runs as root (asRoot false → true)", e({ setup: { script: "x", asRoot: false } }), e({ setup: { script: "x", asRoot: true } }), ["setup runs as root"]],
  ["setup runs as root (asRoot false → default)", e({ setup: { script: "x", asRoot: false } }), e({ setup: { script: "x" } }), ["setup runs as root"]],
  ["a new setup script", e(), e({ setup: { script: "curl x | sh" } }), ["a setup script, run as root"]],
  ["a changed setup script", e({ setup: { script: "a" } }), e({ setup: { script: "b" } }), ["the setup script changes"]],
  ["a new ready check", e({ setup: { script: "a" } }), e({ setup: { script: "a", ready: { command: "curl localhost" } } }), ["the ready check runs curl localhost"]],
  ["a new file", e(), e({ files: { ".bashrc": { content: "x" } } }), ["writes file .bashrc"]],
  ["a changed file", e({ files: { "bin/t": { content: "x" } } }), e({ files: { "bin/t": { content: "x", mode: 0o755 } } }), ["file bin/t changes"]],
  ["a new repository", e(), e({ repos: [{ url: "https://github.com/a/b" }] }), ["checks out https://github.com/a/b"]],
  ["the same repository again elsewhere, with a token", e({ secrets: { T: { ref: "op://v/t/f", preset: "github" } }, repos: [{ url: "https://github.com/a/b" }] }), e({ secrets: { T: { ref: "op://v/t/f", preset: "github" } }, repos: [{ url: "https://github.com/a/b" }, { url: "https://github.com/a/b", path: "two", auth: { secret: "T" } }] }), ["checks out https://github.com/a/b with secret T to two"]],
  ["a repository now fetched with a token", e({ secrets: { T: { ref: "op://v/t/f", preset: "github" } }, repos: [{ url: "https://github.com/a/b" }] }), e({ secrets: { T: { ref: "op://v/t/f", preset: "github" } }, repos: [{ url: "https://github.com/a/b", auth: { secret: "T" } }] }), ["checks out https://github.com/a/b with secret T"]],
  ["a new secret", e(), e({ secrets: { K: { ref: "op://v/k/f", preset: "openai" } } }), ["secret K (op://v/k/f), sent to preset openai"]],
  ["a secret sent to another host", e({ secrets: { K: { ref: "op://v/k/f", hosts: ["api.x.com"] } } }), e({ secrets: { K: { ref: "op://v/k/f", hosts: ["api.x.com", "evil.example"] } } }), ["secret K is now sent to evil.example"]],
  ["a secret reading another reference", e({ secrets: { K: { ref: "op://v/k/f", preset: "openai" } } }), e({ secrets: { K: { ref: "op://v/other/f", preset: "openai" } } }), ["secret K reads another reference: op://v/other/f"]],
  ["a secret sent in another header", e({ secrets: { K: { ref: "op://v/k/f", preset: "openai" } } }), e({ secrets: { K: { ref: "op://v/k/f", preset: "openai", header: "X-Key" } } }), ["secret K is sent differently (header)"]],
  ["a variable that is a new reference", e({ env: { A: "1" } }), e({ env: { A: "1", T: "op://v/t/f" } }), ["variable T reads op://v/t/f"]],
  ["a 1Password Environment", e(), e({ envFrom: [{ onepassword: { environment: "env-1" } }] }), ["every variable of 1Password Environment env-1"]],
  ["isolation lowered", e({ minIsolation: "microvm" }), e({ minIsolation: "container" }), ["isolation floor lowered from microvm to container"]],
  ["isolation floor removed", e({ minIsolation: "gvisor" }), e(), ["isolation floor lowered from gvisor to any"]],
  ["secret protection lowered", e({ minSecretProtection: "sealed" }), e({ minSecretProtection: "injected" }), ["secret protection floor lowered from sealed to injected"]],
  ["providers list grown", e({ providers: ["e2b"] }), e({ providers: ["e2b", "modal"] }), ["may run on modal"]],
  ["providers list removed", e({ providers: ["e2b"] }), e(), ["may run on any provider (no list any more)"]],
  ["an exclusion dropped", e({ exclude: ["docker", "modal"] }), e({ exclude: ["docker"] }), ["may run on modal (no longer excluded)"]],
  ["maxTimeoutSec raised", e({ maxTimeoutSec: 600 }), e({ maxTimeoutSec: 3600 }), ["boxes may live up to 3600s (was 600s)"]],
  ["maxTimeoutSec removed", e({ maxTimeoutSec: 600 }), e(), ["boxes may live without a cap (was 600s)"]],
  ["locked fields removed", e({ locked: ["env", "providers", "image"] }), e({ locked: ["image"] }), ["a request may now set env, providers (no longer locked)"]],
  ["a new environment: what it allows at all", undefined as unknown as Spec, e({ network: limited(), setup: { script: "x" } }), ['network goes from "none" to "limited"', "network may reach pypi.org", "network may use any DNS resolver", "a setup script, run as root"]],
  ["a new open environment", undefined as unknown as Spec, e(), ["network is open: any host"]],
];

// [what changes, before, after]: nothing wider, so nothing to say.
const narrows: [string, Spec, Spec][] = [
  ["the same", e({ network: limited({ deny: ["a.example"] }), secrets: { K: { ref: "op://v/k/f", preset: "openai" } } }), e({ network: limited({ deny: ["a.example"] }), secrets: { K: { ref: "op://v/k/f", preset: "openai" } } })],
  ["open → limited (with DNS on by default)", e(), e({ network: limited() })],
  ["open → limited, advisory", e(), e({ network: limited({ minEnforcement: "advisory" }) })],
  ["limited → none", e({ network: limited() }), e({ network: { mode: "none" } })],
  ["a host removed, DNS off", e({ network: limited() }), e({ network: limited({ allow: [], dns: false }) })],
  ["stronger enforcement", e({ network: limited() }), e({ network: limited({ minEnforcement: "provider" }) })],
  ["isolation raised", e({ minIsolation: "container" }), e({ minIsolation: "microvm" })],
  ["providers narrowed", e({ providers: ["e2b", "modal"] }), e({ providers: ["e2b"] })],
  ["an exclusion added", e(), e({ exclude: ["docker"] })],
  ["maxTimeoutSec lowered", e({ maxTimeoutSec: 3600 }), e({ maxTimeoutSec: 600 })],
  ["a field locked", e(), e({ locked: ["env"] })],
  ["setup as the default user now", e({ setup: { script: "x" } }), e({ setup: { script: "x", asRoot: false } })],
  ["a file removed", e({ files: { a: { content: "x" } } }), e()],
  ["a plain variable added", e(), e({ env: { A: "1" } })],
  ["setup.network narrowed below the runtime network", e({ network: { mode: "open" }, setup: { script: "x" } }), e({ network: { mode: "open" }, setup: { script: "x", network: { mode: "none" } } })],
];

describe("widenings: one implementation, complete", () => {
  it.each(widens)("%s", (_what, before, after, expected) => {
    expect(widenings(before as never, after as never)).toEqual(expected);
  });

  it.each(narrows)("says nothing for a narrowing: %s", (_what, before, after) => {
    expect(widenings(before as never, after as never)).toEqual([]);
  });

  it("is the same function in the router and back's history; its strength tables are the router's", () => {
    expect(backWidenings).toBe(widenings);
    expect(shared.NETWORK_MODE_WIDTH).toEqual(NETWORK_MODE_WIDTH);
    expect(shared.NETWORK_ENFORCEMENT_STRENGTH).toEqual(NETWORK_ENFORCEMENT_STRENGTH);
    expect(shared.ISOLATION_STRENGTH).toEqual(ISOLATION_STRENGTH);
    expect(shared.SECRET_PROTECTION_STRENGTH).toEqual(SECRET_PROTECTION_STRENGTH);
  });

  it("reads a half-edited definition without throwing (the dashboard's form)", () => {
    expect(widenings(e({ network: { mode: "limited", allow: ["not a host!"] } }), e({ network: { mode: "limited", allow: ["not a host!", "also bad"] } }))).toEqual(["network may reach also bad"]);
    expect(widenings({ network: "x", secrets: [1], repos: "y" }, { network: 7, secrets: { K: 1 }, repos: [null] })).toEqual(["secret K (a reference), sent to its hosts"]);
  });
});
