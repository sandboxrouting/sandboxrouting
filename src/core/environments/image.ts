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
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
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
type Fetch = typeof fetch;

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
export function imageBuilderTarget(opts: ImageBuilderOptions, run: Run = runDocker, fetchImpl: Fetch = fetch): ProviderAdapter {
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

    // The local copy, then the pushed one where the registry lets us (deleteFromRegistry).
    async deletePrepared(ref: string) {
      const r = await run(["rmi", "-f", ref]);
      if (r.exitCode !== 0 && !/No such image/i.test(r.stderr)) throw new SandboxRouterError("transient", `docker rmi ${ref}: ${r.stderr.trim()}`, IMAGE_TARGET);
      if (registry && ref.startsWith(`${registry}/`)) await deleteFromRegistry(ref, fetchImpl);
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

// Deleting what was pushed (Docker Registry HTTP API v2, the distribution spec). A registry can
// only delete a manifest, by digest, which drops every tag pointing at it; it can't drop one tag.
// So the tag's manifest is deleted only when no other tag in its repository points at the same
// digest (two builds of the same recipe on one machine can push the same image under two tags).
// A registry that refuses (deletion off: 405; no permission: 401/403; Docker Hub and GHCR don't
// delete through this API) keeps the image until its own retention deletes it, and the build
// record goes anyway: retrying wouldn't change the answer. A registry that can't be reached throws
// a transient error, so the sweep tries again next time.

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** `host[:port]/repo/path:tag` split as Docker reads it: no host part means Docker Hub. */
export function parseImageRef(ref: string): { host: string; base: string; repo: string; tag: string } {
  const at = ref.lastIndexOf(":");
  const slash = ref.indexOf("/");
  if (at < 0 || at < ref.lastIndexOf("/")) throw new SandboxRouterError("invalid", `${ref} has no tag`, IMAGE_TARGET);
  const first = slash < 0 ? "" : ref.slice(0, slash);
  const hasHost = first.includes(".") || first.includes(":") || first === "localhost";
  const host = hasHost ? first : "registry-1.docker.io";
  const repo = ref.slice(hasHost ? slash + 1 : 0, at);
  // Docker talks plain HTTP to a registry on the loopback interface; anything else is HTTPS.
  const loopback = /^(localhost|127(\.\d+){3}|\[::1\])(:\d+)?$/.test(host);
  return { host, base: `${loopback ? "http" : "https"}://${host}`, repo, tag: ref.slice(at + 1) };
}

/** The `auth` Docker saved inline for a registry (`docker login` without a credential helper), if any. */
async function dockerLogin(host: string): Promise<string | undefined> {
  const dir = process.env["DOCKER_CONFIG"] ?? join(homedir(), ".docker");
  try {
    const conf = JSON.parse(await readFile(join(dir, "config.json"), "utf8")) as { auths?: Record<string, { auth?: string }> };
    const auths = conf.auths ?? {};
    const keys = host === "registry-1.docker.io" ? ["https://index.docker.io/v1/", "docker.io", host] : [host, `https://${host}`];
    for (const k of keys) if (auths[k]?.auth) return auths[k].auth;
  } catch {
    /* no config: anonymous */
  }
  return undefined;
}

/** A fetch against one registry repository that answers a 401 challenge (Basic, or a Bearer token) with Docker's saved login, once. */
function registryClient(ref: ReturnType<typeof parseImageRef>, fetchImpl: Fetch) {
  let authorization: string | undefined;
  let tried = false;
  const call = async (method: string, path: string): Promise<Response> => {
    const url = `${ref.base}/v2/${ref.repo}${path}`;
    let res: Response;
    try {
      res = await fetchImpl(url, { method, headers: { Accept: MANIFEST_TYPES, ...(authorization ? { Authorization: authorization } : {}) }, signal: AbortSignal.timeout(30_000) });
    } catch (err) {
      throw new SandboxRouterError("transient", `registry ${ref.host}: ${err instanceof Error ? err.message : String(err)}`, IMAGE_TARGET);
    }
    if (res.status !== 401 || tried) return res;
    tried = true;
    const login = await dockerLogin(ref.host);
    const challenge = res.headers.get("www-authenticate") ?? "";
    if (!login) return res;
    if (/^basic/i.test(challenge)) authorization = `Basic ${login}`;
    else if (/^bearer/i.test(challenge)) {
      const params = Object.fromEntries([...challenge.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1]!.toLowerCase(), m[2]!]));
      if (!params["realm"]) return res;
      const realm = new URL(params["realm"]);
      // The login goes only where Docker would send it: over HTTPS, or to the loopback registry itself.
      if (realm.protocol !== "https:" && realm.origin !== ref.base) return res;
      if (params["service"]) realm.searchParams.set("service", params["service"]);
      realm.searchParams.set("scope", `repository:${ref.repo}:pull,delete`);
      const t = await fetchImpl(realm, { headers: { Authorization: `Basic ${login}` }, signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
      const body = t?.ok ? ((await t.json().catch(() => ({}))) as { token?: string; access_token?: string }) : {};
      const token = body.token ?? body.access_token;
      if (!token) return res;
      authorization = `Bearer ${token}`;
    } else return res;
    return call(method, path);
  };
  return call;
}

/** Whether a registry answer means "it won't do this" (left for its retention) rather than "try again". */
const refused = (status: number) => status === 401 || status === 403 || status === 405 || status === 400;

/**
 * Delete a pushed image's manifest from its registry, unless another tag shares it. Returns what
 * happened, for tests: `deleted`, `gone` (already), `shared` (kept for the other tag) or `refused`.
 */
export async function deleteFromRegistry(tagRef: string, fetchImpl: Fetch = fetch): Promise<"deleted" | "gone" | "shared" | "refused"> {
  const ref = parseImageRef(tagRef);
  const call = registryClient(ref, fetchImpl);
  const digestOf = async (tag: string): Promise<string | undefined | "refused"> => {
    const res = await call("HEAD", `/manifests/${tag}`);
    if (res.status === 404) return undefined;
    if (refused(res.status)) return "refused";
    if (!res.ok) throw new SandboxRouterError("transient", `registry ${ref.host}: HEAD ${ref.repo}:${tag} answered ${res.status}`, IMAGE_TARGET);
    return res.headers.get("docker-content-digest") ?? "refused";
  };
  const digest = await digestOf(ref.tag);
  if (digest === undefined) return "gone";
  if (digest === "refused") return "refused";
  const list = await call("GET", "/tags/list");
  if (refused(list.status)) return "refused";
  if (!list.ok) throw new SandboxRouterError("transient", `registry ${ref.host}: listing ${ref.repo}'s tags answered ${list.status}`, IMAGE_TARGET);
  const tags = ((await list.json().catch(() => ({}))) as { tags?: string[] | null }).tags ?? [];
  for (const other of tags) {
    if (other === ref.tag) continue;
    const d = await digestOf(other);
    if (d === "refused") return "refused";
    if (d === digest) return "shared";
  }
  const del = await call("DELETE", `/manifests/${digest}`);
  if (del.status === 202 || del.ok) return "deleted";
  if (del.status === 404) return "gone";
  if (refused(del.status)) return "refused";
  throw new SandboxRouterError("transient", `registry ${ref.host}: deleting ${ref.repo}@${digest} answered ${del.status}`, IMAGE_TARGET);
}
