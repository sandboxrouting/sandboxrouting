// Docker's egress proxy script, run here with node (no Docker): CONNECT and plain HTTP to servers
// in this process, allowed and refused by its policy file, which it rereads per connection.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, type Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileNetwork } from "../src/index.js";
import { PROXY_SCRIPT, proxyPolicy } from "../src/providers/docker-egress.js";

let proxy: ChildProcess;
let proxyPort = 0;
let dir = "";
let file = "";
const servers: Server[] = [];
let a = 0;
let b = 0;

const listen = (name: string) =>
  new Promise<number>((r) => {
    const s = createServer((_req, res) => res.end(`hello from ${name}`));
    servers.push(s);
    s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port));
  });

const setPolicy = (p: Parameters<typeof compileNetwork>[0]) => writeFileSync(file, JSON.stringify(proxyPolicy(compileNetwork(p))));

/** CONNECT through the proxy; the status line it answers, and what a GET over the tunnel returned. */
function tunnel(target: string): Promise<{ status: string; body?: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(proxyPort, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let buf = "";
    let opened = false;
    s.on("data", (c) => {
      buf += c.toString();
      if (!opened && buf.includes("\r\n\r\n")) {
        const status = buf.split("\r\n")[0]!;
        if (!status.includes(" 200")) return resolve({ status }), s.destroy();
        opened = true;
        buf = "";
        s.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
      }
    });
    s.on("end", () => resolve({ status: "HTTP/1.1 200", body: buf.split("\r\n\r\n")[1] }));
    s.on("error", reject);
  });
}

/** A plain-HTTP request through the proxy: status and body. */
function viaProxy(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: proxyPort, method: "GET", path: url, headers: { host: new URL(url).host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

beforeAll(async () => {
  a = await listen("a");
  b = await listen("b");
  dir = mkdtempSync(join(tmpdir(), "sbr-proxy-"));
  file = join(dir, "policy.json");
  setPolicy({ mode: "limited", allow: [`a.test:${a}`] });
  proxyPort = 20000 + Math.floor(Math.random() * 20000);
  proxy = spawn(process.execPath, ["-e", PROXY_SCRIPT], { env: { ...process.env, SBR_POLICY_FILE: file, SBR_PROXY_PORT: String(proxyPort), SBR_PROXY_HOSTS: JSON.stringify({ "a.test": "127.0.0.1" }) }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((r) => connect(proxyPort, "127.0.0.1").on("connect", function (this: { destroy(): void }) { this.destroy(); r(true); }).on("error", () => r(false)));
    if (up) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("proxy didn't start");
});
afterAll(() => {
  proxy?.kill();
  for (const s of servers) s.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("docker's egress proxy", () => {
  it("allows exactly the listed name and port, by CONNECT and by plain HTTP", async () => {
    setPolicy({ mode: "limited", allow: [`a.test:${a}`] });
    expect(await tunnel(`a.test:${a}`)).toEqual({ status: "HTTP/1.1 200", body: "hello from a" });
    expect((await viaProxy(`http://a.test:${a}/`)).body).toBe("hello from a");
    expect((await tunnel(`a.test:${b}`)).status).toMatch(/403/);
    expect((await viaProxy(`http://a.test:${b}/`)).status).toBe(403);
    // The same machine by address is another destination.
    expect((await tunnel(`127.0.0.1:${a}`)).status).toMatch(/403/);
  });

  it("a bare name means ports 80 and 443; an address with no port means every port", async () => {
    setPolicy({ mode: "limited", allow: ["a.test"] });
    expect((await tunnel(`a.test:${a}`)).status).toMatch(/403/);
    setPolicy({ mode: "limited", allow: ["127.0.0.1"] });
    expect((await tunnel(`127.0.0.1:${a}`)).body).toBe("hello from a");
    expect((await tunnel(`127.0.0.1:${b}`)).body).toBe("hello from b");
  });

  it("deny wins, the metadata endpoints are always refused, and none refuses everything", async () => {
    setPolicy({ mode: "limited", allow: ["127.0.0.0/8"], deny: [`127.0.0.1:${b}`] });
    expect((await tunnel(`127.0.0.1:${a}`)).body).toBe("hello from a");
    expect((await tunnel(`127.0.0.1:${b}`)).status).toMatch(/403/);
    setPolicy({ mode: "open" });
    expect((await tunnel(`127.0.0.1:${b}`)).body).toBe("hello from b");
    expect((await tunnel("169.254.169.254:80")).status).toMatch(/403/);
    expect((await viaProxy("http://169.254.169.254/latest/meta-data/")).status).toBe(403);
    setPolicy({ mode: "open", deny: ["a.test"] });
    expect((await tunnel(`a.test:${a}`)).body).toBe("hello from a");
    setPolicy({ mode: "none" });
    expect((await tunnel(`127.0.0.1:${a}`)).status).toMatch(/403/);
  });

  it("an allowed destination that refuses the connection is a 502, not a hang", async () => {
    setPolicy({ mode: "limited", allow: ["127.0.0.1"] });
    expect((await tunnel("127.0.0.1:1")).status).toMatch(/502/);
  });
});
