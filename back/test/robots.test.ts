// api.sandboxrouting.com is in the Search Console domain property. A 401 or a 404 there is an
// indexing error, so the host is not a site: robots.txt refuses every crawler, and every
// response says noindex.
import { afterEach, describe, expect, it } from "vitest";
import { closeAll, fixture } from "./helpers.js";

afterEach(closeAll);

describe("crawlers", () => {
  it("answers robots.txt with a disallow and marks every response noindex", async () => {
    const f = await fixture();
    const robots = await f.app.request("/robots.txt");
    expect(robots.status).toBe(200);
    expect(robots.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(robots.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(robots.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");

    const missing = await f.app.request("/");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-robots-tag")).toBe("noindex, nofollow");

    const health = await f.app.request("/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });
});
