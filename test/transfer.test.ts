// pushDir and pullPaths through the remote client, in parts, against boxes that are real
// directories with a real shell (localshell): what goes in comes out, git-ignored files stay home,
// a corrupt part is caught, and the scratch directory goes on every outcome.

import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { randomBytes } from "node:crypto";
import { connectRouter, createServer, MemoryLedger, SandboxRouter, type SandboxHandle } from "../src/index.js";
import { pullPaths, pushDir } from "../src/client/transfer.js";
import { localShellProvider } from "./localshell.js";

const run = promisify(execFile);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function temp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function remoteBox() {
  const p = localShellProvider({ id: "shell" });
  const r = new SandboxRouter({ providers: [p], ledger: new MemoryLedger(), env: {}, config: { providers: { shell: { freeTier: { kind: "unlimited" } } } } });
  const server: Server = createServer(r).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  cleanup.push(() => new Promise((ok) => server.close(ok)));
  const api = await connectRouter({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const sbx = await api.create();
  cleanup.push(() => sbx.kill());
  return { sbx, home: p.dirs.get(sbx.providerSandboxId)! };
}

const scratchLeft = async () => (existsSync("/tmp/sbr-xfer") ? (await readdir("/tmp/sbr-xfer")).length : 0);

describe("pushDir and pullPaths", () => {
  it("sends a git checkout's files in parts, without what git ignores, and pulls globs back", async () => {
    const repo = await temp("sbr-push-");
    await run("git", ["init", "-q"], { cwd: repo });
    await mkdir(join(repo, "src/deep"), { recursive: true });
    const big = randomBytes(5000);
    await writeFile(join(repo, "src/deep/blob.bin"), big);
    await writeFile(join(repo, "README.md"), "hello");
    await writeFile(join(repo, ".gitignore"), "secret.env\nnode_modules/\n");
    await writeFile(join(repo, "secret.env"), "TOKEN=1");
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules/x.js"), "x");

    const { sbx, home } = await remoteBox();
    const before = await scratchLeft();
    const sent = await pushDir(sbx, repo, { to: "work", partBytes: 1024 });
    expect(sent.parts).toBeGreaterThan(1);
    expect(await readFile(join(home, "work/README.md"), "utf8")).toBe("hello");
    expect(Buffer.compare(await readFile(join(home, "work/src/deep/blob.bin")), big)).toBe(0);
    expect(existsSync(join(home, "work/secret.env"))).toBe(false);
    expect(existsSync(join(home, "work/node_modules"))).toBe(false);

    await sbx.commands.run('mkdir -p "$HOME/work/dist" && echo built > "$HOME/work/dist/app.js" && echo log > "$HOME/work/run.log"');
    const out = await temp("sbr-pull-");
    const got = await pullPaths(sbx, ["dist/**", "dist", "*.log", "missing/*"], out, { partBytes: 1024 });
    expect(got.bytes).toBeGreaterThan(0);
    expect(await readFile(join(out, "dist/app.js"), "utf8")).toBe("built\n");
    expect(await readFile(join(out, "run.log"), "utf8")).toBe("log\n");
    expect(await scratchLeft()).toBe(before);
  });

  it("pulls nothing, without failing, when no pattern matches", async () => {
    const { sbx } = await remoteBox();
    expect(await pullPaths(sbx, ["coverage/**"], await temp("sbr-pull-"))).toEqual({ bytes: 0, parts: 0 });
  });

  it("catches a part that arrives corrupt, and still removes the scratch directory", async () => {
    const dir = await temp("sbr-plain-");
    await writeFile(join(dir, "a.bin"), randomBytes(4000));
    const { sbx } = await remoteBox();
    const before = await scratchLeft();
    const tampered: SandboxHandle = {
      ...sbx,
      commands: sbx.commands,
      files: {
        ...sbx.files,
        write: async (path, content) => {
          const bytes = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
          if (path.endsWith("part-0001")) bytes[0] = bytes[0]! ^ 0xff;
          return sbx.files.write(path, bytes);
        },
      },
    } as SandboxHandle;
    await expect(pushDir(tampered, dir, { partBytes: 1024 })).rejects.toThrow(/corrupt/);
    expect(await scratchLeft()).toBe(before);
  });
});
