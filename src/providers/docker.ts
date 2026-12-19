// Local Docker: free and unlimited on your own machine. Uses the `docker` CLI, so it works
// with Docker Desktop, Colima, OrbStack or Podman's docker shim. Isolation is a container,
// not a microVM: fine for your own agents, weaker for untrusted code (use gVisor via
// `options.runtime: "runsc"` if installed).

import { spawn } from "node:child_process";
import { defineProvider, withCwdEnv } from "./util.js";
import { SandboxRouterError } from "../core/errors.js";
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
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/**
 * Sealed egress for brokered secrets: the box joins its own `--internal` network (no route out),
 * where the only other member is a relay that forwards one port to the broker. The network has
 * no address on the host, so the box can't reach this machine's services either. A broker on
 * this machine is reached through the default bridge, so it must listen there (0.0.0.0 or the
 * docker0 address), not on 127.0.0.1 alone.
 */
async function seal(id: string, origin: string, timeoutSec: number, relayImage: string): Promise<Sealed> {
  const u = new URL(origin);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  const local = LOOPBACK.has(u.hostname);
  const alias = local ? "sbr-broker" : u.hostname;
  const target = local ? "host.docker.internal" : u.hostname;
  const name = id.replace(/[^A-Za-z0-9_.-]/g, "-");
  const network = `sbr-net-${name}`;
  // Networks left by boxes that ended on their own (--rm at the deadline): drop the unused ones.
  await docker(["network", "prune", "-f", "--filter", `label=${NET_LABEL}=1`]);
  // No address on the host either, so the box can't reach services listening on this machine.
  await must(["network", "create", "--internal", "-o", "com.docker.network.bridge.inhibit_ipv4=true", "--label", `${NET_LABEL}=1`, network]);
  try {
    // On the default bridge to reach the broker, then on the box's network under the broker's name.
    // It stops itself a minute after the box's deadline.
    await must([
      "run", "-d", "--rm", "--name", relayName(network), "--label", `${NET_LABEL}.relay=1`,
      "--add-host", "host.docker.internal:host-gateway", "--entrypoint", "sh", relayImage,
      "-c", `exec timeout ${Math.ceil(timeoutSec) + 60} socat TCP-LISTEN:${port},fork,reuseaddr TCP:${target}:${port}`,
    ], { timeoutMs: 5 * 60_000 });
    await must(["network", "connect", "--alias", alias, network, relayName(network)]);
  } catch (err) {
    await unseal(network);
    throw err;
  }
  return { network, from: u.origin, to: local ? `${u.protocol}//${alias}:${port}` : u.origin };
}

const relayName = (network: string) => network.replace(/^sbr-net-/, "sbr-relay-");

async function unseal(network: string): Promise<void> {
  await docker(["rm", "-f", relayName(network)]);
  await docker(["network", "rm", network]);
}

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
    // Brokered secrets: an internal network whose only way out is a relay to the broker.
    egressLock: true,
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
    let sealed: Sealed | undefined;
    if (spec.egressAllow?.length) {
      sealed = await seal(String(spec.metadata["sandboxrouting.id"]), spec.egressAllow[0]!, spec.timeoutSec, String(ctx.options["relayImage"] ?? RELAY_IMAGE));
      args.push("--network", sealed.network, "--label", `${NET_LABEL}=${sealed.network}`, "--cap-drop", "NET_RAW", "--cap-drop", "NET_ADMIN", "--security-opt", "no-new-privileges");
      env = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.startsWith(sealed!.from) ? sealed!.to + v.slice(sealed!.from.length) : v]));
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
      if (sealed) await unseal(sealed.network);
      throw err;
    }
    return { providerSandboxId: r.stdout.trim().slice(0, 12), cpu: spec.cpu, memoryMiB: spec.memoryMiB };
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
    const net = (await docker(["inspect", "-f", `{{index .Config.Labels "${NET_LABEL}"}}`, id])).stdout.trim();
    try {
      await must(["rm", "-f", id]);
    } finally {
      if (net && net !== "<no value>") await unseal(net);
    }
  },

  // A prepared environment is the set-up container committed to a local image (filesystem only:
  // no processes or memory). Its env is the image's own plus whatever the container got at create,
  // which for a build box is nothing: the router passes a build box's variables per exec.
  async snapshotForReuse(id, name) {
    const ref = `${name}:${PREPARED_TAG}`;
    await must(["commit", "--change", `LABEL ${PREPARED_LABEL}=1`, id, ref], { timeoutMs: 30 * 60_000 });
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
