// Local Docker: free and unlimited on your own machine. Uses the `docker` CLI, so it works
// with Docker Desktop, Colima, OrbStack or Podman's docker shim. Isolation is a container,
// not a microVM: fine for your own agents, weaker for untrusted code (use gVisor via
// `options.runtime: "runsc"` if installed).

import { spawn } from "node:child_process";
import { defineProvider, withCwdEnv } from "./util.js";
import { SandboxRouterError } from "../core/errors.js";
import { POLICY_FILE, PROXY_ALIAS, PROXY_PORT, PROXY_SCRIPT, proxyEnv, proxyPolicy, RECHECK_PATH } from "./docker-egress.js";
import type { CompiledNetwork } from "../core/environments/types.js";
import type { ExecResult } from "../core/types.js";

interface RunOpts {
  input?: Buffer;
  timeoutMs?: number;
  onStdout?: (s: string) => void;
  onStderr?: (s: string) => void;
}

function docker(args: string[], opts: RunOpts = {}): Promise<ExecResult & { stdoutBytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env["SBR_DOCKER_BIN"] ?? "docker", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs);
    child.stdout.on("data", (b: Buffer) => {
      out.push(b);
      opts.onStdout?.(b.toString());
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString();
      opts.onStderr?.(b.toString());
    });
    child.on("error", (err) =>
      reject(
        (err as NodeJS.ErrnoException).code === "ENOENT"
          ? new SandboxRouterError("auth", "docker is not installed or not on PATH", "docker")
          : err,
      ),
    );
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      const stdoutBytes = Buffer.concat(out);
      resolve({ stdout: stdoutBytes.toString(), stdoutBytes, stderr, exitCode: code ?? 137 });
    });
    child.stdin.end(opts.input);
  });
}

async function must(args: string[], opts: RunOpts = {}) {
  const r = await docker(args, opts);
  if (r.exitCode !== 0) {
    const msg = r.stderr.trim();
    throw new SandboxRouterError(/No such container|is not running/i.test(msg) ? "not_found" : "transient", `docker ${args[0]}: ${msg}`, "docker");
  }
  return r;
}

const LABEL = "sandboxrouting=1";
/** On images made by `snapshotForReuse` (prepared environments): what `listPrepared` lists. */
const PREPARED_LABEL = "sandboxrouting.prepared";
/** The tag of a prepared image: `<name>:prepared`. */
const PREPARED_TAG = "prepared";
const NET_LABEL = "sandboxrouting.net";
/** Default relay image: socat on Alpine. `options.relayImage` picks another with sh, timeout and socat. */
const RELAY_IMAGE = "alpine/socat:latest";

interface Sealed {
  network: string;
  /** Broker origin as the router knows it, and as the box reaches it through the relay. */
  from: string;
  to: string;
  /** The name the box reaches the broker by (kept off the egress proxy). */
  alias: string;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
/** Default egress proxy image: any with sh, timeout and node. `options.egressProxyImage` picks another. */
const PROXY_IMAGE = "node:22-alpine";

const netName = (id: string) => `sbr-net-${id.replace(/[^A-Za-z0-9_.-]/g, "-")}`;
const relayName = (network: string) => network.replace(/^sbr-net-/, "sbr-relay-");
const proxyName = (network: string) => network.replace(/^sbr-net-/, "sbr-egress-");

/**
 * The box's own `--internal` network: no route out, and no address on the host either, so the
 * box can't reach this machine's services. Its only other members are the ones added here.
 */
async function boxNetwork(id: string): Promise<string> {
  const network = netName(id);
  // Networks left by boxes that ended on their own (--rm at the deadline): drop the unused ones,
  // but not one another create made a moment ago and hasn't put its box on yet.
  await docker(["network", "prune", "-f", "--filter", `label=${NET_LABEL}=1`, "--filter", "until=10m"]);
  await must(["network", "create", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--label", `${NET_LABEL}=1`, network]);
  return network;
}

/**
 * Sealed egress for brokered secrets: a relay on the box's network forwards one port to the
 * broker. A broker on this machine is reached through the default bridge, so it must listen
 * there (0.0.0.0 or the docker0 address), not on 127.0.0.1 alone.
 */
async function seal(network: string, origin: string, timeoutSec: number, relayImage: string): Promise<Sealed> {
  const u = new URL(origin);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  const local = LOOPBACK.has(u.hostname);
  const alias = local ? "sbr-broker" : u.hostname;
  const target = local ? "host.docker.internal" : u.hostname;
  // On the default bridge to reach the broker, then on the box's network under the broker's name.
  // It stops itself a minute after the box's deadline.
  await must([
    "run", "-d", "--rm", "--name", relayName(network), "--label", `${NET_LABEL}.relay=1`,
    "--add-host", "host.docker.internal:host-gateway", "--entrypoint", "sh", relayImage,
    "-c", `exec timeout ${Math.ceil(timeoutSec) + 60} socat TCP-LISTEN:${port},fork,reuseaddr TCP:${target}:${port}`,
  ], { timeoutMs: 5 * 60_000 });
  await must(["network", "connect", "--alias", alias, network, relayName(network)]);
  return { network, from: u.origin, to: local ? `${u.protocol}//${alias}:${port}` : u.origin, alias };
}

interface ProxyOptions {
  image: string;
  timeoutSec: number;
  /** `--add-host` entries for the proxy (name → address or `host-gateway`): tests point names at this machine. */
  hosts: Record<string, string>;
}

/** The egress proxy (docker-egress.ts): on the default bridge, and on the box's network as `sbr-egress`. */
async function startProxy(network: string, n: CompiledNetwork, o: ProxyOptions): Promise<void> {
  const hosts = Object.entries(o.hosts).flatMap(([name, addr]) => ["--add-host", `${name}:${addr}`]);
  await must([
    "run", "-d", "--rm", "--init", "--name", proxyName(network), "--label", `${NET_LABEL}.proxy=1`, ...hosts,
    "-e", `SBR_POLICY=${JSON.stringify(proxyPolicy(n))}`, "-e", `SBR_POLICY_FILE=${POLICY_FILE}`, "-e", `SBR_PROXY_PORT=${PROXY_PORT}`,
    "-e", `SBR_PROXY_SCRIPT=${PROXY_SCRIPT}`,
    "--entrypoint", "sh", o.image, "-c", `exec timeout ${Math.ceil(o.timeoutSec) + 60} node -e "$SBR_PROXY_SCRIPT"`,
  ], { timeoutMs: 5 * 60_000 });
  await must(["network", "connect", "--alias", PROXY_ALIAS, network, proxyName(network)]);
  // Listening before the box's first command runs.
  for (let i = 0; i < 100; i++) {
    const r = await docker(["exec", proxyName(network), "node", "-e", `require("net").connect(${PROXY_PORT},"127.0.0.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`]);
    if (r.exitCode === 0) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new SandboxRouterError("transient", "docker: the egress proxy didn't start listening", "docker");
}

async function unseal(network: string): Promise<void> {
  await docker(["rm", "-f", relayName(network), proxyName(network)]);
  await docker(["network", "rm", network]);
}

/** What setNetwork needs to start a proxy the box didn't have at create, per box. */
const proxyOpts = new Map<string, ProxyOptions>();

export const dockerProvider = defineProvider({
  info: {
    id: "docker",
    name: "Local Docker",
    homepage: "https://docs.docker.com/engine/",
    env: [],
    capabilities: ["customImage", "pause", "ports"],
    isolation: "container",
    selfHosted: true,
    freeTier: { tier: { kind: "unlimited" }, notes: "Runs on this machine; costs nothing but your CPU." },
    pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    surfaces: { cli: "docker", rest: "Docker Engine API (unix socket)" },
    // The box's own internal network, whose only ways out are a relay to the broker (sealed
    // brokered secrets) and an egress proxy that enforces the network policy. That is the router's
    // own enforcement, not a provider's ("router" in the network facet).
    egress: {
      control: "force-proxy",
      match: ["host", "wildcard", "ip", "ipv6", "cidr4", "cidr6", "port"],
      denylist: ["host", "wildcard", "ip", "ipv6", "cidr4", "cidr6"],
      denyWins: true,
      setAt: "create",
      liveUpdate: true,
      dnsWithAllowlist: "proxy",
      enforced: "outside",
      source: "https://docs.docker.com/reference/cli/docker/network/create/",
      checked: "2026-12-19",
    },
    // Prepared environments: `docker commit` of the set-up container, a local image.
    prepareVersion: "1",
  },

  isConfigured(ctx) {
    return ctx.env["SBR_DOCKER"] !== "0";
  },

  async create(spec, ctx) {
    const image = spec.prepared?.ref ?? spec.nativeTemplate ?? spec.image ?? String(ctx.options["image"] ?? "python:3.12-slim");
    const args = ["run", "-d", "--rm", "--init", "--label", LABEL, "--label", `sandboxrouting.id=${spec.metadata["sandboxrouting.id"]}`];
    args.push("--cpus", String(spec.cpu), "--memory", `${spec.memoryMiB}m`);
    let env = spec.env;
    let network: string | undefined;
    const net = spec.compiledNetwork;
    const opts: ProxyOptions = {
      image: String(ctx.options["egressProxyImage"] ?? PROXY_IMAGE),
      timeoutSec: spec.timeoutSec,
      hosts: (ctx.options["egressProxyHosts"] as Record<string, string> | undefined) ?? {},
    };
    if (spec.egressAllow?.length || net) {
      network = await boxNetwork(String(spec.metadata["sandboxrouting.id"]));
      try {
        let bypass: string[] = [];
        if (spec.egressAllow?.length) {
          const sealed = await seal(network, spec.egressAllow[0]!, spec.timeoutSec, String(ctx.options["relayImage"] ?? RELAY_IMAGE));
          env = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.startsWith(sealed.from) ? sealed.to + v.slice(sealed.from.length) : v]));
          bypass = [sealed.alias];
        }
        if (net) {
          // `none` gets no proxy: nothing else on the network. The variables are set anyway, so a
          // policy setNetwork widens later (the runtime one after a stricter setup) needs no restart.
          if (net.mode !== "none") await startProxy(network, net, opts);
          env = { ...env, ...proxyEnv(bypass) };
        }
      } catch (err) {
        await unseal(network);
        throw err;
      }
      args.push("--network", network, "--label", `${NET_LABEL}=${network}`, "--cap-drop", "NET_RAW", "--cap-drop", "NET_ADMIN", "--security-opt", "no-new-privileges");
    }
    if (ctx.options["runtime"]) args.push("--runtime", String(ctx.options["runtime"]));
    if (spec.needs?.includes("ports") || ctx.options["publishAll"]) args.push("-P");
    for (const p of (ctx.options["ports"] as number[] | undefined) ?? []) args.push("-p", `127.0.0.1::${p}`);
    for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
    // The container stops itself at the deadline, like a cloud sandbox would.
    args.push(image, "sh", "-c", `sleep ${spec.timeoutSec}`);
    let r: Awaited<ReturnType<typeof must>>;
    try {
      r = await must(args, { timeoutMs: 10 * 60_000 });
    } catch (err) {
      if (network) await unseal(network);
      throw err;
    }
    const id = r.stdout.trim().slice(0, 12);
    if (net) proxyOpts.set(id, opts);
    return { providerSandboxId: id, cpu: spec.cpu, memoryMiB: spec.memoryMiB };
  },

  async setNetwork(id, n) {
    const network = (await must(["inspect", "-f", `{{index .Config.Labels "${NET_LABEL}"}}`, id])).stdout.trim();
    if (!network || network === "<no value>") throw new SandboxRouterError("unsupported", `docker box ${id} was created without a network policy, so it has none to change`, "docker");
    const proxy = proxyName(network);
    const running = (await docker(["inspect", "-f", "{{.State.Running}}", proxy])).stdout.trim() === "true";
    if (n.mode === "none") {
      // Nothing left on the network but the box (and the broker relay, when sealed).
      if (running) await must(["rm", "-f", proxy]);
      if ((await docker(["inspect", proxy])).exitCode === 0) throw new SandboxRouterError("transient", `docker: the egress proxy of ${id} is still there`, "docker");
      return;
    }
    if (!running) {
      const opts = proxyOpts.get(id);
      if (!opts) throw new SandboxRouterError("unsupported", `docker box ${id} has no egress proxy and this process didn't create it`, "docker");
      await startProxy(network, n, opts);
    }
    const want = JSON.stringify(proxyPolicy(n));
    // Replaced whole (rename), and read back: the proxy rereads it on every connection.
    await must(["exec", "-i", proxy, "sh", "-c", `cat > ${POLICY_FILE}.new && mv ${POLICY_FILE}.new ${POLICY_FILE}`], { input: Buffer.from(want) });
    const got = (await must(["exec", proxy, "cat", POLICY_FILE])).stdout;
    if (got !== want) throw new SandboxRouterError("transient", `docker: the egress proxy of ${id} didn't take the policy`, "docker");
    // Connections opened under the old policy (a daemon setup started, a tunnel it holds) are
    // checked against the new one, and cut where it refuses them, before this returns.
    const cut = await docker(["exec", proxy, "node", "-e", `require("http").get("http://127.0.0.1:${PROXY_PORT}${RECHECK_PATH}",(r)=>process.exit(r.statusCode===200?0:1)).on("error",()=>process.exit(1))`]);
    if (cut.exitCode !== 0) throw new SandboxRouterError("transient", `docker: the egress proxy of ${id} didn't check its open connections against the policy`, "docker");
  },

  async exec(id, command, opts) {
    const args = ["exec", "-i"];
    for (const [k, v] of Object.entries(opts.env ?? {})) args.push("-e", `${k}=${v}`);
    if (opts.cwd) args.push("-w", opts.cwd);
    args.push(id, "sh", "-c", command);
    const r = await docker(args, {
      timeoutMs: opts.timeoutSec ? opts.timeoutSec * 1000 : undefined,
      onStdout: opts.onStdout,
      onStderr: opts.onStderr,
    });
    if (r.exitCode !== 0 && /No such container|is not running/i.test(r.stderr)) {
      throw new SandboxRouterError("not_found", r.stderr.trim(), "docker");
    }
    return { stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode };
  },

  async readFile(id, path) {
    const r = await must(["exec", id, "cat", path]);
    return new Uint8Array(r.stdoutBytes);
  },

  async writeFile(id, path, data) {
    await must(["exec", "-i", id, "sh", "-c", withCwdEnv(`mkdir -p "$(dirname "$P")" && cat > "$P"`, { env: { P: path } })], {
      input: Buffer.from(data),
    });
  },

  async getUrl(id, port) {
    const r = await must(["port", id, String(port)]);
    const first = r.stdout.trim().split("\n")[0] ?? "";
    if (!first) throw new SandboxRouterError("unsupported", `port ${port} is not published (create with needs: ["ports"])`, "docker");
    return `http://${first.replace("0.0.0.0", "127.0.0.1")}`;
  },

  async pause(id) {
    await must(["pause", id]);
  },

  async resume(id) {
    await must(["unpause", id]);
  },

  async kill(id) {
    proxyOpts.delete(id);
    const net = (await docker(["inspect", "-f", `{{index .Config.Labels "${NET_LABEL}"}}`, id])).stdout.trim();
    try {
      await must(["rm", "-f", id]);
    } finally {
      if (net && net !== "<no value>") await unseal(net);
    }
  },

  // A prepared environment is the set-up container committed to a local image (filesystem only:
  // no processes or memory). The router passes a build box's variables per exec, so what the
  // container got at create is only this adapter's own (the egress proxy's variables): each is put
  // back to the base image's value, or emptied, as is its network label. A box started from the
  // image gets its own network and variables at create.
  async snapshotForReuse(id, name) {
    const ref = `${name}:${PREPARED_TAG}`;
    const changes = ["--change", `LABEL ${PREPARED_LABEL}=1`, "--change", `LABEL ${NET_LABEL}=""`];
    const box = JSON.parse((await must(["inspect", "-f", "{{json .Config}}", id])).stdout) as { Env?: string[] | null; Image?: string };
    const base = box.Image ? JSON.parse((await must(["image", "inspect", "-f", "{{json .Config.Env}}", box.Image])).stdout) as string[] | null : [];
    const baseEnv = new Map((base ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
    for (const e of box.Env ?? []) {
      const k = e.slice(0, e.indexOf("="));
      if (baseEnv.get(k) !== e.slice(k.length + 1)) changes.push("--change", `ENV ${k}=${JSON.stringify(baseEnv.get(k) ?? "")}`);
    }
    await must(["commit", ...changes, id, ref], { timeoutMs: 30 * 60_000 });
    const size = Number((await docker(["image", "inspect", "-f", "{{.Size}}", ref])).stdout.trim());
    return { ref, ...(Number.isFinite(size) && size > 0 ? { bytes: size } : {}) };
  },

  async deletePrepared(ref) {
    const r = await docker(["rmi", "-f", ref]);
    if (r.exitCode !== 0 && !/No such image/i.test(r.stderr)) throw new SandboxRouterError("transient", `docker rmi: ${r.stderr.trim()}`, "docker");
  },

  async listPrepared(prefix) {
    const r = await must(["images", "--filter", `label=${PREPARED_LABEL}=1`, "--format", "{{.Repository}}:{{.Tag}}"]);
    return r.stdout
      .split("\n")
      .filter((l) => l.startsWith(prefix) && l.endsWith(`:${PREPARED_TAG}`))
      .map((ref) => ({ ref, name: ref.slice(0, -PREPARED_TAG.length - 1) }));
  },

  async listAlive() {
    const r = await must(["ps", "-q", "--no-trunc", "--filter", `label=${LABEL}`]);
    return r.stdout.split("\n").filter(Boolean).map((s) => s.slice(0, 12));
  },
});
