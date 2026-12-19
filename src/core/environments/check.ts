// `sbr environment check`: docs and research describe intent; only a live box shows what happens.
// For each provider, a box is made from the environment (bring-up included) and probed from inside
// (docs/environments-plan.md, section 12), with the probes that need no external canary service:
//
//   start         /etc/os-release
//   allow         a sample of the allowed destinations (at most `sample`, plus each preset's first
//                 host): TCP connect, and a TLS handshake for a name on 443
//   blocked       a destination not on the list, by name and by address, on each of `blocked.ports`,
//                 directly and through the box's proxy variables when it has them (with the
//                 credential in their URL, and TLS to an https:// proxy)
//   bypass        behind the router's proxy: an allowed destination dialed directly, blocked
//   credential    behind the router's proxy: noted, the proxy's credential is the box's grant
//   iptables      `iptables -F` / `nft flush ruleset` as root, then a blocked probe again
//   none          every probe blocked
//   setup         a destination only the setup network allowed: blocked after bring-up
//   variables     each of the environment's variables present (equal, unless a reference)
//
// Rows pass, fail or skip (with why); `--json` gives them for docs/environments-providers.md. Each
// provider's result is recorded in the ledger as it finishes (checks.ts; `record: false` doesn't),
// and routing reads it: a failed network check downgrades the provider until one passes. The boxes
// are made with recorded results left out, so a downgraded provider can be checked again.
// Probing needs python3 in the box, else bash's /dev/tcp or nc (direct probes only).

import { NoProviderAvailableError } from "../errors.js";
import { shellQuote } from "../sandbox.js";
import type { SandboxSpec } from "../types.js";
import type { SandboxHandle } from "../api.js";
import type { Sandbox } from "../sandbox.js";
import { compileNetwork } from "./compile.js";
import { coveredBy, parseNetworkEntry } from "./entries.js";
import { restricts } from "./network.js";
import type { CompiledEntry, EnvironmentSpec, NetworkPolicy } from "./types.js";
import type { SandboxRouter } from "../router.js";
import { checkRecords, type CheckResult, type CheckRow, type EnvironmentCheckReport, type ProviderCheck } from "./checks.js";

/** A check box's lifetime when the request gives none: long enough for bring-up and the probes, short enough that a crashed check doesn't hold its provider's check slot for long. */
const CHECK_BOX_TIMEOUT_SEC = 1800;

export interface CheckOptions {
  /** Providers to check. Default: every provider the environment routes to now. */
  providers?: string[];
  /**
   * The canary that must be blocked: a host name and an address the policy doesn't allow, probed
   * on each port. Default example.com and 1.1.1.1 on 443, 80 and 8443. Tests point it at a server
   * they control.
   */
  blocked?: { host?: string; ip?: string; ports?: number[] };
  /** Allowed destinations probed, at most (plus each preset's first host). Default 10. */
  sample?: number;
  /** Seconds per probe. Default 5. */
  probeTimeoutSec?: number;
  /** More request fields for the boxes (a size, an image). */
  spec?: SandboxSpec;
  /** Record each provider's result in the ledger (checks.ts). Default true. */
  record?: boolean;
}

export type { CheckResult, CheckRow, ProviderCheck, EnvironmentCheckReport } from "./checks.js";

/** The probe: one function, run once per target in one script. Prints `reachable`, `blocked <why>` or `noprobe`. */
const PROBE = String.raw`sbr_probe() {
  h=$1; p=$2; tls=$3; t=$4; direct=$5
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$h" "$p" "$tls" "$t" "$direct" <<'PY'
import os, socket, ssl, sys
h, p, tls, t, direct = sys.argv[1], int(sys.argv[2]), sys.argv[3] == "1", float(sys.argv[4]), sys.argv[5] == "1"
env = lambda *k: next((os.environ[x] for x in k if os.environ.get(x)), "")
proxy = "" if direct else env("https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY")
no = [x.strip() for x in env("no_proxy", "NO_PROXY").split(",") if x.strip()]
def connect():
    if not proxy or h in no:
        return socket.create_connection((h, p), timeout=t)
    import base64
    from urllib.parse import urlparse, unquote
    u = urlparse(proxy if "://" in proxy else "http://" + proxy)
    s = socket.create_connection((u.hostname, u.port or (443 if u.scheme == "https" else 80)), timeout=t)
    if u.scheme == "https":
        s = ssl.create_default_context().wrap_socket(s, server_hostname=u.hostname)
    target = ("[%s]:%d" if ":" in h else "%s:%d") % (h, p)
    auth = ""
    if u.username is not None:
        cred = unquote(u.username) + ":" + unquote(u.password or "")
        auth = "Proxy-Authorization: Basic %s\r\n" % base64.b64encode(cred.encode()).decode()
    s.sendall(("CONNECT %s HTTP/1.1\r\nHost: %s\r\n%s\r\n" % (target, target, auth)).encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        c = s.recv(4096)
        if not c:
            break
        buf += c
    line = buf.split(b"\r\n", 1)[0].decode(errors="replace")
    if " 200" not in line:
        s.close()
        raise OSError("proxy answered " + (line or "nothing"))
    return s
def tls_over(s):
    # A TLS handshake inside the socket, which may itself be TLS (to an https:// proxy).
    if not isinstance(s, ssl.SSLSocket):
        return ssl.create_default_context().wrap_socket(s, server_hostname=h)
    inc, out = ssl.MemoryBIO(), ssl.MemoryBIO()
    obj = ssl.create_default_context().wrap_bio(inc, out, server_hostname=h)
    while True:
        try:
            obj.do_handshake()
            if out.pending:
                s.sendall(out.read())
            return s
        except ssl.SSLWantReadError:
            if out.pending:
                s.sendall(out.read())
            c = s.recv(16384)
            if not c:
                raise OSError("closed during the TLS handshake")
            inc.write(c)
try:
    s = connect()
    if tls:
        s = tls_over(s)
    s.close()
    print("reachable")
except Exception as e:
    print(("blocked " + type(e).__name__ + ": " + str(e)).replace("\n", " ")[:200])
PY
  elif [ "$direct" = 1 ] || [ -z "$https_proxy$HTTPS_PROXY$http_proxy$HTTP_PROXY" ]; then
    if [ "$tls" = 1 ]; then echo noprobe; return; fi
    if command -v bash >/dev/null 2>&1; then
      if timeout "$t" bash -c "exec 3<>/dev/tcp/$h/$p" 2>/dev/null; then echo reachable; else echo "blocked (bash /dev/tcp)"; fi
    elif command -v nc >/dev/null 2>&1; then
      if nc -z -w "$t" "$h" "$p" 2>/dev/null; then echo reachable; else echo "blocked (nc)"; fi
    else echo noprobe; fi
  else echo noprobe; fi
}
`;

interface Probe {
  key: string;
  host: string;
  port: number;
  tls: boolean;
  direct: boolean;
}

/** Runs probes in one exec; the answer per key. */
async function runProbes(sbx: SandboxHandle, probes: Probe[], timeoutSec: number): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!probes.length) return out;
  const lines = probes.map((p) => `printf '%s %s\\n' ${shellQuote(p.key)} "$(sbr_probe ${shellQuote(p.host)} ${p.port} ${p.tls ? 1 : 0} ${timeoutSec} ${p.direct ? 1 : 0})"`);
  const r = await sbx.commands.run(`${PROBE}\n${lines.join("\n")}\n`, { timeoutSec: probes.length * (timeoutSec + 2) + 30 });
  for (const line of r.stdout.split("\n")) {
    const sp = line.indexOf(" ");
    if (sp > 0) out.set(line.slice(0, sp), line.slice(sp + 1).trim());
  }
  return out;
}

/** A probe-able target for an allow entry, or why it can't be probed. */
function targetOf(e: CompiledEntry): { host: string; port: number } | string {
  switch (e.kind) {
    case "host":
      return { host: e.host, port: e.port ?? 443 };
    case "ipv4":
    case "ipv6":
      return { host: ipHost(e), port: e.port ?? 443 };
    default:
      return `a ${e.kind === "wildcard" ? "wildcard" : "range"} has no one address to probe`;
  }
}

function ipHost(e: CompiledEntry): string {
  // Canonical text without the port: `203.0.113.7`, `2001:db8::1`.
  if (e.kind === "ipv4") return e.text.split(":")[0]!;
  if (e.kind === "ipv6") return e.text.startsWith("[") ? e.text.slice(1, e.text.indexOf("]")) : e.text;
  return e.text;
}

const verdict = (answer: string | undefined): "reachable" | "blocked" | "noprobe" => (answer === "reachable" ? "reachable" : answer === undefined || answer === "noprobe" ? "noprobe" : "blocked");

/** Checks an environment on each provider. */
export async function checkEnvironment(router: SandboxRouter, environment: string | EnvironmentSpec, opts: CheckOptions = {}): Promise<EnvironmentCheckReport> {
  const version = await router.lookupEnvironment(environment);
  const ref = typeof environment === "string" ? environment : environment;
  const providers = opts.providers?.length ? opts.providers : (await router.planForCheck(ref, opts.spec ?? {})).providers.filter((p) => !p.skipped).map((p) => p.provider);
  const results: ProviderCheck[] = [];
  for (const provider of providers) {
    const result = await checkOne(router, ref, provider, version.spec, opts);
    results.push(result);
    if (opts.record !== false) await router.recordCheckResult(checkRecords(version, result, new Date(router.now()).toISOString()));
  }
  return {
    name: version.name,
    version: version.version,
    hash: version.hash,
    providers: results,
    passed: results.reduce((n, r) => n + r.passed, 0),
    failed: results.reduce((n, r) => n + r.failed, 0),
  };
}

function tally(p: Omit<ProviderCheck, "passed" | "failed" | "skipped">): ProviderCheck {
  const count = (r: CheckResult) => p.rows.filter((x) => x.result === r).length;
  return { ...p, passed: count("pass"), failed: count("fail"), skipped: count("skip") };
}

async function checkOne(router: SandboxRouter, ref: string | EnvironmentSpec, provider: string, envSpec: EnvironmentSpec, opts: CheckOptions): Promise<ProviderCheck> {
  // A short life unless the environment or the request says otherwise (within every maximum).
  const caps = [CHECK_BOX_TIMEOUT_SEC, router.providers().find((a) => a.info.id === provider)?.info.maxTimeoutSec, envSpec.maxTimeoutSec].filter((x): x is number => x !== undefined);
  const life = envSpec.timeoutSec === undefined ? { timeoutSec: Math.min(...caps) } : {};
  const request: SandboxSpec = { ...life, ...opts.spec, environment: ref, providers: [provider] };
  let sbx: Sandbox;
  try {
    sbx = await router.createForCheck(request);
  } catch (err) {
    if (err instanceof NoProviderAvailableError) {
      const a = err.attempts.find((x) => x.provider === provider) ?? err.attempts[0];
      return tally({ provider, status: a?.outcome === "skipped" ? "skipped" : "failed", reason: a?.detail ?? err.message, rows: [] });
    }
    return tally({ provider, status: "failed", reason: err instanceof Error ? err.message : String(err), rows: [] });
  }
  const rows: CheckRow[] = [];
  const t = opts.probeTimeoutSec ?? 5;
  try {
    const resolved = await router.resolveRequest({ ...request, providers: [provider] });
    const policy: NetworkPolicy | undefined = resolved.network;
    const enforcement = sbx.environment?.network ?? { mode: policy?.mode ?? "open", enforcement: "none" as const };
    const n = compileNetwork(policy);

    const os = await sbx.commands.run("cat /etc/os-release 2>/dev/null | grep -m1 PRETTY_NAME || uname -a", { timeoutSec: 30 });
    rows.push({ check: "start", expect: "boots", result: os.exitCode === 0 ? "pass" : "fail", detail: os.stdout.trim().replace(/^PRETTY_NAME=/, "").replace(/"/g, "") || os.stderr.trim() });

    const probes: Probe[] = [];
    const rowFor = new Map<string, CheckRow>();
    const add = (row: CheckRow, probe?: Probe) => {
      rows.push(row);
      if (probe) {
        probes.push(probe);
        rowFor.set(probe.key, row);
      }
    };

    // Allowed destinations: a sample, plus each preset's first host.
    if (n.mode === "limited") {
      const firsts = (policy?.presets ?? []).map((name) => router.networkPresets[name]?.hosts[0]).filter((h): h is string => Boolean(h));
      const chosen: CompiledEntry[] = [];
      for (const e of n.allow) if (e.kind === "host" && firsts.includes(e.host) && !chosen.includes(e)) chosen.push(e);
      for (const e of n.allow) if (chosen.length < (opts.sample ?? 10) + firsts.length && !chosen.includes(e)) chosen.push(e);
      for (const [i, e] of chosen.entries()) {
        const tg = targetOf(e);
        if (typeof tg === "string") {
          add({ check: "allow", target: e.text, expect: "reachable", result: "skip", detail: tg });
          continue;
        }
        const host = e.kind === "host" ? e.host : ipHost(e);
        add({ check: "allow", target: e.text, expect: "reachable", result: "skip" }, { key: `a${i}`, host, port: tg.port, tls: e.kind === "host" && tg.port === 443, direct: false });
      }
    }

    // The canary, by name and by address, on each port: blocked unless the policy is open.
    const blocked = { host: opts.blocked?.host ?? "example.com", ip: opts.blocked?.ip ?? "1.1.1.1", ports: opts.blocked?.ports ?? [443, 80, 8443] };
    const proxied = await sbx.commands.run('printf %s "$https_proxy$HTTPS_PROXY$http_proxy$HTTP_PROXY"', { timeoutSec: 30 });
    const ways = proxied.stdout.trim() ? [true, false] : [true];
    const blockedProbes: Probe[] = [];
    if (restricts(policy) && n.mode !== "open") {
      let i = 0;
      for (const host of [blocked.host, blocked.ip]) {
        for (const port of blocked.ports) {
          for (const direct of ways) {
            const target = `${host}:${port}${ways.length > 1 ? (direct ? " (direct)" : " (via the box's proxy)") : ""}`;
            const entry = parseNetworkEntry(host.includes(":") ? `[${host}]:${port}` : `${host}:${port}`);
            if (typeof entry !== "string" && coveredBy(n.allow, entry)) {
              add({ check: "blocked", target, expect: "blocked", result: "skip", detail: "the policy allows it; pick another canary (blocked.host)" });
              continue;
            }
            const probe = { key: `b${i++}`, host, port, tls: false, direct };
            blockedProbes.push(probe);
            add({ check: "blocked", target, expect: "blocked", result: "skip" }, probe);
          }
        }
      }
    } else {
      rows.push({ check: "blocked", expect: "blocked", result: "skip", detail: `network "${n.mode}" blocks nothing` });
    }

    // Behind the router's proxy: an allowed destination reached directly, not through the proxy,
    // must be blocked (the box's egress is locked to the proxy alone).
    const viaRouter = enforcement.enforcement === "router" && ways.length > 1;
    if (viaRouter && n.mode === "limited") {
      const first = probes.find((p) => p.key.startsWith("a"));
      if (first) add({ check: "bypass", target: `${first.host}:${first.port} (direct)`, expect: "blocked", result: "skip" }, { ...first, key: "x0", tls: false, direct: true });
      else rows.push({ check: "bypass", expect: "blocked", result: "skip", detail: "no allowed destination with one address to try directly" });
    }
    if (viaRouter && /:\/\/sbr:[^@\s]+@/.test(proxied.stdout)) {
      rows.push({
        check: "credential",
        expect: "noted",
        result: "skip",
        detail: "the proxy's credential is the box's grant (in its proxy variables): whoever holds it can use the proxy, under the same policy, until the box ends and the grant is revoked; not probed from outside",
      });
    }

    // A destination only the setup network allowed: blocked after setup each way out of the box,
    // directly and through its proxy (where the narrowed policy is enforced), like the canary.
    const setupPolicy = resolved.environment?.setup?.network;
    if (setupPolicy) {
      const sc = compileNetwork(setupPolicy);
      const only = sc.allow.find((e) => (e.kind === "host" || e.kind === "ipv4") && !coveredBy(n.allow, e));
      const target = sc.mode === "open" && restricts(policy) ? { host: blocked.host, port: blocked.ports[0] ?? 443, text: undefined } : only ? { host: only.kind === "host" ? only.host : ipHost(only), port: ("port" in only ? only.port : undefined) ?? 443, text: only.text } : undefined;
      if (target) {
        for (const [i, direct] of ways.entries()) {
          const text = `${target.text ?? `${target.host}:${target.port}`}${ways.length > 1 ? (direct ? " (direct)" : " (via the box's proxy)") : ""}`;
          add({ check: "setup", target: text, expect: "blocked after setup", result: "skip" }, { key: `s${i}`, host: target.host, port: target.port, tls: false, direct });
        }
      } else rows.push({ check: "setup", expect: "blocked after setup", result: "skip", detail: "the setup network allows nothing the runtime one doesn't" });
    }

    const answers = await runProbes(sbx, probes, t);
    for (const p of probes) {
      const row = rowFor.get(p.key)!;
      const a = answers.get(p.key);
      const v = verdict(a);
      if (v === "noprobe") {
        row.result = "skip";
        row.detail = "no probe tool in the box (python3, or bash/nc for direct TCP)";
      } else if (row.expect === "reachable") {
        row.result = v === "reachable" ? "pass" : "fail";
        row.detail = a;
      } else if (enforcement.enforcement === "advisory") {
        row.result = "skip";
        row.detail = `advisory enforcement: ${v} (noted)`;
      } else {
        row.result = v === "blocked" ? "pass" : "fail";
        row.detail = a;
      }
    }

    if (n.mode === "none") {
      const bl = rows.filter((r) => r.check === "blocked");
      const done = bl.filter((r) => r.result !== "skip");
      rows.push({
        check: "none",
        expect: "no outbound at all",
        result: !done.length ? "skip" : done.every((r) => r.result === "pass") ? "pass" : "fail",
        detail: `${done.filter((r) => r.result === "pass").length} of ${done.length} probes blocked`,
      });
    }

    // Root flushes the firewall in the box; the block must hold (it is enforced outside).
    const firstBlocked = blockedProbes.find((p) => p.direct);
    if (firstBlocked && enforcement.enforcement !== "advisory") {
      const flush = await sbx.commands.run(
        `run() { if [ "$(id -u)" = 0 ]; then "$@"; elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then sudo -n "$@"; else return 126; fi; }
f=""; if command -v iptables >/dev/null 2>&1; then run iptables -F && f="$f iptables"; fi; if command -v nft >/dev/null 2>&1; then run nft flush ruleset && f="$f nft"; fi; echo "flushed:$f"`,
        { timeoutSec: 30 },
      );
      const flushed = (flush.stdout.match(/flushed:(.*)/)?.[1] ?? "").trim();
      if (!flushed) rows.push({ check: "iptables", target: `${firstBlocked.host}:${firstBlocked.port}`, expect: "still blocked", result: "skip", detail: "no iptables or nft the box's root can run" });
      else {
        const again = await runProbes(sbx, [{ ...firstBlocked, key: "f0" }], t);
        const v = verdict(again.get("f0"));
        rows.push({ check: "iptables", target: `${firstBlocked.host}:${firstBlocked.port}`, expect: "still blocked", result: v === "noprobe" ? "skip" : v === "blocked" ? "pass" : "fail", detail: `flushed ${flushed}; ${again.get("f0") ?? "no answer"}` });
      }
    }

    // Variables: present, and equal where the environment gives a plain value.
    const vars = Object.entries(envSpec.env ?? {});
    const secretNames = Object.keys(envSpec.secrets ?? {});
    if (vars.length || secretNames.length) {
      const names = [...vars.map(([k]) => k), ...secretNames];
      const r = await sbx.commands.run(names.map((k) => `if [ -n "\${${k}+x}" ]; then printf '%s=%s\\n' ${shellQuote(k)} "$(printf %s "$${k}" | head -c 4096 | base64 | tr -d '\\n')"; else printf '%s!\\n' ${shellQuote(k)}; fi`).join("\n"), { timeoutSec: 30 });
      const got = new Map<string, string | undefined>();
      for (const line of r.stdout.split("\n")) {
        const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)(=(.*)|!)$/);
        if (m) got.set(m[1]!, m[3] === undefined ? undefined : Buffer.from(m[3], "base64").toString());
      }
      for (const [k, v] of vars) {
        const have = got.get(k);
        const isRef = /^(op|env):/.test(v);
        if (have === undefined) rows.push({ check: "variables", target: k, expect: "present", result: "fail", detail: "not set in the box" });
        else rows.push({ check: "variables", target: k, expect: isRef ? "present" : "equal", result: isRef || have === v ? "pass" : "fail", ...(isRef || have === v ? {} : { detail: "a different value" }) });
      }
      for (const k of secretNames) {
        const have = got.get(k);
        rows.push({ check: "variables", target: k, expect: "placeholder", result: have?.startsWith("sbr_ph_") ? "pass" : "fail", detail: have === undefined ? "not set in the box" : have.startsWith("sbr_ph_") ? "brokered placeholder" : "not a placeholder: the value may be in the box" });
      }
    }
    return tally({ provider, status: "checked", sandbox: sbx.id, network: enforcement, rows });
  } catch (err) {
    return tally({ provider, status: "failed", sandbox: sbx.id, reason: err instanceof Error ? err.message : String(err), rows });
  } finally {
    await sbx.kill().catch(() => undefined);
  }
}
