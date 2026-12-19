import type { NextConfig } from "next";
import { fileURLToPath } from "node:url";

const config: NextConfig = {
  // A self-contained server for the Docker image, traced from the repository root (npm workspaces).
  output: "standalone",
  outputFileTracingRoot: fileURLToPath(new URL("..", import.meta.url)),
  poweredByHeader: false,
  // The environment editor runs back's pure environment diff in the browser, from its TypeScript
  // source (lib/environment-form.ts).
  transpilePackages: ["@sandboxrouting/back"],
  async headers() {
    // A private dashboard: never indexed, never framed.
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Robots-Tag", value: "noindex, nofollow" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Content-Type-Options", value: "nosniff" },
        ],
      },
    ];
  },
};

export default config;
