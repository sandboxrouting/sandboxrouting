// The OCI image tier (docs/environments-plan.md 7.3; config `environments.imageBuilder`): one image
// built with local Docker from the environment's recipe (`FROM <image>`, its files, its setup
// script as one `RUN`), which every `customImage` provider without a prepared build of its own can
// start from. Tagged `<registry>/sbr-<env>:<hash12>` and pushed when a registry is configured;
// without one, `sbr-<env>:<hash12>` stays on this machine and only the docker provider uses it.
//
// One home for its state: an image build is an ordinary prepared build (builds.ts) whose target is
// the pseudo-provider `oci-image` (key `<env>@<hash>/oci-image`), made by `buildPrepared` from the
// same recipe as any declarative build, retired, deleted and orphan-checked by the same sweep. Its
// target is an adapter the router never routes to; it only builds, lists and deletes images.
//
// What it never does: bake a repository (an environment with repositories isn't built: they are
// fetched on every create, and never pushed to a registry), bake a variable (the recipe has none),
// or run setup with more network than the environment gives setup (`none` builds with
// `--network none`; `limited` isn't built, since `docker build` can't enforce an allowlist).

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxRouterError } from "../errors.js";
import type { ExecResult, PreparedArtifact, PrepareRequest, ProviderAdapter, ResolvedSpec } from "../types.js";
import { compileNetwork } from "./compile.js";
import type { CompiledNetwork } from "./types.js";

/** The pseudo-provider id image builds are keyed by. */
export const IMAGE_TARGET = "oci-image";
/** Bumped when what goes into an image changes (it is part of the cache key, with the registry). */
const IMAGE_BUILDER_VERSION = "1";
/** On every image the tier builds: what `listPrepared` lists (not the docker provider's own label). */
export const IMAGE_LABEL = "sandboxrouting.image";
/** Providers that can start from an image that was never pushed: the local daemon's. */
export const LOCAL_IMAGE_PROVIDERS = ["docker"] as const;

export interface ImageBuilderOptions {
  via: "docker";
  registry?: string;
}

type Run = (args: string[], o?: { timeoutMs?: number }) => Promise<ExecResult>;

const runDocker: Run = (args, o = {}) =>
  new Promise((ok, fail) => {
    const p = spawn("docker", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    p.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    const timer = o.timeoutMs ? setTimeout(() => p.kill("SIGKILL"), o.timeoutMs) : undefined;
    p.on("error", (err) => {
      clearTimeout(timer);
      fail(new SandboxRouterError("transient", `docker: ${err.message}`, IMAGE_TARGET));
    });
    p.on("close", (code) => {
      clearTimeout(timer);
      ok({ stdout, stderr, exitCode: code ?? 1 });
    });
  });

/** The image's repository and tag for an artifact name `sbr-<env>-<hash12>[-<ledger id>]`: `sbr-<env>:<hash12>[-<ledger id>]`. */
export function imageTag(artifact: string, registry?: string): string {
  const m = /^(sbr-.+)-([0-9a-f]{12}-[0-9a-f]{8})$/.exec(artifact) ?? /^(sbr-.+)-([0-9a-f]{12})$/.exec(artifact);
  if (!m) throw new SandboxRouterError("invalid", `${artifact} isn't an artifact name`, IMAGE_TARGET);
  return `${registry ? `${registry}/` : ""}${m[1]}:${m[2]}`;
}

/** The network `docker build` gets for setup: none, or the default bridge for open. Anything else can't be enforced there. */
function buildNetwork(n: CompiledNetwork | undefined): "none" | "default" | { problem: string } {
  if (!n || (n.mode === "open" && !n.deny.some((d) => !d.implicit))) return "default";
  if (n.mode === "none") return "none";
  return { problem: `setup's network is "${n.mode}"${n.mode === "open" ? " with a deny list" : ""}, which docker build can't enforce (only none or open)` };
}

/**
 * Why `spec`'s environment can't be built as an image, or undefined. Needs an `image` to build
 * from, no repositories (never baked into an image), and a setup network docker build can enforce.
 */
export function imageBuildProblem(spec: ResolvedSpec): string | undefined {
  const applied = spec.environment;
  if (!applied) return "no environment";
  if (!spec.image) return "the environment gives no image to build from";
  if (applied.repos?.length) return "repositories are never baked into an image (they are fetched on every create)";
  const net = buildNetwork(compileNetwork(applied.setup?.network ?? spec.network));
  return typeof net === "object" ? net.problem : undefined;
}

/** Whether a provider can start from the image tier's images: any `customImage` one when they are pushed, else the local daemon's. */
export function canUseImage(adapter: ProviderAdapter, registry: string | undefined): boolean {
  if (!adapter.info.capabilities.includes("customImage")) return false;
  return registry !== undefined || (LOCAL_IMAGE_PROVIDERS as readonly string[]).includes(adapter.info.id);
}

const unsupported = () => {
  throw new SandboxRouterError("unsupported", `${IMAGE_TARGET} builds images; it makes no sandboxes`, IMAGE_TARGET);
};

/** The image tier's build target: an adapter that builds, lists and deletes images, and is never routed to. */
export function imageBuilderTarget(opts: ImageBuilderOptions, run: Run = runDocker): ProviderAdapter {
  const registry = opts.registry;
  return {
    info: {
      id: IMAGE_TARGET,
      name: registry ? `OCI image (built with Docker, pushed to ${registry})` : "OCI image (built with local Docker)",
      homepage: "https://docs.docker.com/reference/cli/docker/buildx/build/",
      env: [],
      capabilities: [],
      freeTier: { tier: { kind: "unlimited" }, notes: "Built on this machine." },
      pricing: { vcpuSecondUsd: 0, gibSecondUsd: 0, defaultCpu: 1, defaultMemoryMiB: 1024 },
      // The registry is in the cache key: another registry is another image.
      prepareVersion: `${IMAGE_BUILDER_VERSION}:${registry ?? "local"}`,
    },
    create: unsupported,
    exec: unsupported,
    kill: unsupported,

    async buildPrepared(req: PrepareRequest) {
      const network = buildNetwork(compileNetwork(req.setupNetwork));
      if (typeof network === "object") throw new SandboxRouterError("invalid", network.problem, IMAGE_TARGET);
      const tag = imageTag(req.name, registry);
      const dir = await mkdtemp(join(tmpdir(), "sbr-image-"));
      try {
        await writeFile(join(dir, "Dockerfile"), req.dockerfile);
        const args = ["build", "--network", network, "--label", `${IMAGE_LABEL}=1`, "--label", `sandboxrouting.artifact=${req.name}`, "-t", tag, dir];
        const built = await run(args, { timeoutMs: req.timeoutSec * 1000 + 120_000 });
        if (built.exitCode !== 0) throw new SandboxRouterError("invalid", `docker build failed (exit ${built.exitCode}): ${(built.stderr || built.stdout).trim().slice(-1500)}`, IMAGE_TARGET);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      const size = await run(["image", "inspect", "-f", "{{.Size}}", tag]);
      const bytes = Number(size.stdout.trim());
      if (registry) {
        // Only images without repositories get here, and the recipe holds no variables: nothing private is pushed but the setup's own output.
        const pushed = await run(["push", tag], { timeoutMs: 30 * 60_000 });
        if (pushed.exitCode !== 0) throw new SandboxRouterError("transient", `docker push ${tag} failed: ${(pushed.stderr || pushed.stdout).trim().slice(-800)}`, IMAGE_TARGET);
      }
      return { ref: tag, ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}) };
    },

    // The local copy only: a registry keeps what was pushed until its own retention deletes it.
    async deletePrepared(ref: string) {
      const r = await run(["rmi", "-f", ref]);
      if (r.exitCode !== 0 && !/No such image/i.test(r.stderr)) throw new SandboxRouterError("transient", `docker rmi ${ref}: ${r.stderr.trim()}`, IMAGE_TARGET);
    },

    async listPrepared(prefix: string): Promise<PreparedArtifact[]> {
      const r = await run(["images", "--filter", `label=${IMAGE_LABEL}=1`, "--format", "{{.Repository}}:{{.Tag}}"]);
      if (r.exitCode !== 0) throw new SandboxRouterError("transient", `docker images: ${r.stderr.trim()}`, IMAGE_TARGET);
      const out: PreparedArtifact[] = [];
      for (const ref of r.stdout.split("\n").filter(Boolean)) {
        const at = ref.lastIndexOf(":");
        const repo = ref.slice(0, at).split("/").pop()!;
        const name = `${repo}-${ref.slice(at + 1)}`;
        // Only this tier's images for this registry (or none): another registry's are another router's.
        if (ref !== imageTagOrUndefined(name, registry)) continue;
        if (name.startsWith(prefix)) out.push({ ref, name });
      }
      return out;
    },
  };
}

function imageTagOrUndefined(name: string, registry: string | undefined): string | undefined {
  try {
    return imageTag(name, registry);
  } catch {
    return undefined;
  }
}
