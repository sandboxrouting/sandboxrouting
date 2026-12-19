// Pasting a repository's environment.json on the environment page: what is refused before it is
// sent, and what is sent (a definition of this page's environment).
import { describe, expect, it } from "vitest";
import { IMPORT_LIMIT_BYTES, parseImport } from "@/lib/environment-import";

describe("importing a definition", () => {
  it("takes a definition object, named after this page", () => {
    expect(parseImport(' { "image": "node:22", "setup": { "script": "npm ci" } } ', "web")).toEqual({ ok: true, spec: { name: "web", image: "node:22", setup: { script: "npm ci" } } });
    expect(parseImport('{ "name": "web", "image": "node:22" }', "web")).toEqual({ ok: true, spec: { name: "web", image: "node:22" } });
  });

  it("says when the file names another environment, and uses this page's name", () => {
    expect(parseImport('{ "name": "app", "image": "node:22" }', "web")).toEqual({ ok: true, spec: { name: "web", image: "node:22" }, renamedFrom: "app" });
  });

  it("refuses nothing pasted, what isn't JSON, what isn't an object, and too much", () => {
    expect(parseImport("  ", "web")).toMatchObject({ ok: false, message: expect.stringMatching(/Paste/) });
    expect(parseImport("{ image: node }", "web")).toMatchObject({ ok: false, message: expect.stringMatching(/isn't JSON/) });
    expect(parseImport("[1, 2]", "web")).toMatchObject({ ok: false, message: expect.stringMatching(/JSON object/) });
    expect(parseImport('"node:22"', "web")).toMatchObject({ ok: false, message: expect.stringMatching(/JSON object/) });
    expect(parseImport(JSON.stringify({ description: "x".repeat(IMPORT_LIMIT_BYTES) }), "web")).toMatchObject({ ok: false, message: expect.stringMatching(/512 KiB/) });
  });

  it("refuses a secret's value: a definition holds references only", () => {
    expect(parseImport('{ "secrets": { "OPENAI_API_KEY": { "value": "sk-live" } } }', "web")).toMatchObject({ ok: false, message: expect.stringMatching(/secrets\.OPENAI_API_KEY holds a value/) });
    expect(parseImport('{ "secrets": { "OPENAI_API_KEY": { "ref": "op://Sandbox/OpenAI/credential" } } }', "web")).toMatchObject({ ok: true });
  });
});
