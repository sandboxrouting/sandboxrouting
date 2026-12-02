// The static export draws every card at once. Two at once must both come back as PNGs:
// next/og's shared parser used to throw when a second card started early.
import { describe, expect, it } from "vitest";
import { ogImage } from "../src/lib/og";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

describe("og images", () => {
  it("draws two cards at the same time", async () => {
    const [a, b] = await Promise.all([
      ogImage({ title: "License", line: "MIT" }),
      ogImage({ title: "Development", line: "npm run lint|typecheck|test|build -w back (or -w dashboard)." }),
    ]);
    for (const res of [a, b]) {
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      const bytes = Buffer.from(await res.arrayBuffer());
      expect(bytes.subarray(0, 8)).toEqual(PNG);
      expect(bytes.length).toBeGreaterThan(1000);
    }
  });
});
