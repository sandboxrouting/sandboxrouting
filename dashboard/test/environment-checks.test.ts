// The Compatibility tab's "Last check" column: what it says for a provider never checked, one that
// passed, and one whose failed network check downgrades it in routing.
import { describe, expect, it } from "vitest";
import { lastCheckText, lastCheckTitle } from "@/lib/environment-checks";

describe("the last check column", () => {
  it("says never, the date and the network result, and a downgrade", () => {
    expect(lastCheckText(undefined)).toBe("never");
    expect(lastCheckTitle(undefined)).toBeUndefined();
    expect(lastCheckText({ checkedAt: "2026-12-01T10:00:00.000Z", environment: "ci", network: "pass" })).toBe("2026-12-01, network passed");
    expect(lastCheckTitle({ checkedAt: "2026-12-01T10:00:00.000Z", environment: "ci", network: "pass" })).toBe("Checked with ci");
    expect(lastCheckText({ checkedAt: "2026-12-01T10:00:00.000Z", environment: "ci" })).toBe("2026-12-01");
    const down = { checkedAt: "2026-12-02T10:00:00.000Z", environment: "ci", network: "fail" as const, downgraded: "its last network check failed on 2026-12-02: blocked example.com:443: expected blocked" };
    expect(lastCheckText(down)).toBe("2026-12-02, network failed (downgraded)");
    expect(lastCheckTitle(down)).toMatch(/^Routing skips it for that network: its last network check failed on 2026-12-02/);
  });
});
