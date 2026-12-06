import { SandboxRouter, MemoryLedger, defineProvider, type ProviderAdapter, type FreeTier, type Capability, type ExecResult, type Isolation } from "../src/index.js";

export interface FakeOpts {
  id: string;
  tier: FreeTier;
  rate?: number; // $/vCPU-second
  concurrency?: number;
  maxLifetimeSec?: number;
  capabilities?: Capability[];
  selfHosted?: boolean;
  env?: string[];
  /** Thrown by create, in order; undefined means succeed. */
  createErrors?: (unknown | undefined)[];
  createDelayMs?: number;
  /** Answers the runner-host audit's commands (src/core/runner-host.ts) like a small Linux box. */
  shell?: FakeShell;
  maxTimeoutSec?: number;
  isolation?: Isolation;
}

/** Switches for the simulated box; each breaks one thing a pipeline job's runner needs. */
export interface FakeShell {
  /** /etc/os-release's contents. Default Debian 12's. */
  osRelease?: string;
  /** End every process a command started when its exec returns, as some providers do. */
  killLeftovers?: boolean;
  /** Refuse outbound connections. */
  offline?: boolean;
  /** The exec's user can't read files written through the file API. */
  hideFiles?: boolean;
  /** Throw (not answer) on a command that matches. */
  throwOn?: RegExp;
}

export const DEBIAN_OS_RELEASE = [
  'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
  'NAME="Debian GNU/Linux"',
  'VERSION_ID="12"',
  "ID=debian",
  "",
].join("\n");

export interface Fake extends ProviderAdapter {
  created: string[];
  killed: string[];
  files: Map<string, Uint8Array>;
}

export function fakeProvider(o: FakeOpts): Fake {
  let n = 0;
  const created: string[] = [];
  const killed: string[] = [];
  const files = new Map<string, Uint8Array>();
  const errors = [...(o.createErrors ?? [])];
  const alive = new Set<string>();
  let pids = 100;
  /** The audit's commands, answered as a box with the switches in `o.shell` would; undefined for any other. */
  const simulate = (id: string, command: string): ExecResult | undefined => {
    const sh = o.shell!;
    if (sh.throwOn?.test(command)) throw new Error("connection reset while the command ran");
    if (command === "cat /etc/os-release") return { stdout: sh.osRelease ?? DEBIAN_OS_RELEASE, stderr: "", exitCode: 0 };
    if (command.includes("setsid ")) {
      const pid = ++pids;
      if (!sh.killLeftovers) alive.add(`${id}:${pid}`);
      return { stdout: `${pid}\n`, stderr: "", exitCode: 0 };
    }
    const kill0 = /^kill -0 (\d+)$/.exec(command);
    if (kill0) {
      return alive.has(`${id}:${kill0[1]}`)
        ? { stdout: "", stderr: "", exitCode: 0 }
        : { stdout: "", stderr: `sh: kill: (${kill0[1]}) - No such process\n`, exitCode: 1 };
    }
    if (command.includes("sbr-reach")) {
      return sh.offline
        ? { stdout: "sbr-reach curl 000\n", stderr: "curl: (7) Failed to connect to example.com port 443: Connection refused\n", exitCode: 7 }
        : { stdout: "sbr-reach curl 200\n", stderr: "", exitCode: 0 };
    }
    const cat = /^id -un .*; cat '([^']+)'$/.exec(command);
    if (cat) {
      const data = files.get(`${id}:${cat[1]}`);
      if (sh.hideFiles || !data) return { stdout: "runner\n", stderr: `cat: ${cat[1]}: Permission denied\n`, exitCode: 1 };
      return { stdout: `runner\n${new TextDecoder().decode(data)}`, stderr: "", exitCode: 0 };
    }
    return undefined;
  };
  const adapter = defineProvider({
    info: {
      id: o.id,
      name: o.id,
      homepage: "https://example.test",
      env: o.env ?? [],
      capabilities: o.capabilities ?? ["fileList"],
      selfHosted: o.selfHosted,
      maxTimeoutSec: o.maxTimeoutSec,
      isolation: o.isolation,
      freeTier: { tier: o.tier, concurrency: o.concurrency, maxLifetimeSec: o.maxLifetimeSec },
      pricing: { vcpuSecondUsd: o.rate ?? 0.00001, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
    },
    async create() {
      if (o.createDelayMs) await new Promise((r) => setTimeout(r, o.createDelayMs));
      const err = errors.shift();
      if (err) throw err;
      const id = `${o.id}-${++n}`;
      created.push(id);
      return { providerSandboxId: id };
    },
    async exec(id, command, opts) {
      if (killed.includes(id)) throw Object.assign(new Error("sandbox not found"), { status: 404 });
      const simulated = o.shell && simulate(id, command);
      if (simulated) {
        opts.onStdout?.(simulated.stdout);
        return simulated;
      }
      // Like every adapter, it hands its output to the callbacks too.
      const stdout = `${id}: ${command}\n`;
      opts.onStdout?.(stdout);
      return { stdout, stderr: "", exitCode: command.startsWith("exit ") ? Number(command.slice(5)) : 0 };
    },
    async readFile(id, path) {
      const data = files.get(`${id}:${path}`);
      if (!data) throw Object.assign(new Error(`${path} not found`), { status: 404 });
      return data;
    },
    async writeFile(id, path, data) {
      files.set(`${id}:${path}`, data);
    },
    async kill(id) {
      killed.push(id);
    },
  });
  return Object.assign(adapter, { created, killed, files });
}

export function clock(start = Date.UTC(2026, 10, 11, 12, 0, 0)) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
    set: (ms: number) => {
      t = ms;
    },
  };
}

export function router(providers: ProviderAdapter[], config: unknown = {}, c = clock()) {
  return { router: new SandboxRouter({ providers, config, ledger: new MemoryLedger(), env: {}, now: c.now }), clock: c };
}
