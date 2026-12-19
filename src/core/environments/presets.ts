// Network presets: named lists of destinations an environment's `network.presets` can name
// (`package-managers`, `github`, …), plain data with where each list came from and when it was
// checked, like the free-tier terms. Config `environments.networkPresets` adds lists or replaces
// built-in ones. A preset is expanded into `allow` when the environment is merged (merge.ts), so a
// policy, its compiled form and the box's record show the exact hosts, never a name whose meaning
// could change later. Package-manager hosts move (new CDNs, mirrors): an out-of-date list breaks an
// install, not the lock, and `sbr environment check` probes each preset's first host.

import { SandboxRouterError } from "../errors.js";
import { SECRET_PRESETS, type SecretPreset } from "../secrets/bindings.js";
import type { NetworkPolicy } from "./types.js";

export interface NetworkPreset {
  /** Destinations in `allow` syntax. The first is what `check` probes. */
  hosts: string[];
  description?: string;
  /** Where the list comes from (the registry's docs). */
  source?: string;
  /** When it was last checked against the source. */
  checked?: string;
}

const CHECKED = "2026-12-19";

/** The secret presets' services, for `llm-apis`: one list of hosts for both features. */
const LLM_SERVICES = ["openai", "anthropic", "gemini", "openrouter", "groq", "mistral", "together", "deepseek", "huggingface"] as const;
/** Hosts of LLM services the secret presets don't carry yet. */
const LLM_EXTRA: Record<string, string[]> = {
  openrouter: ["openrouter.ai"],
  mistral: ["api.mistral.ai"],
  together: ["api.together.xyz"],
  deepseek: ["api.deepseek.com"],
  huggingface: ["huggingface.co", "*.huggingface.co", "*.hf.co"],
};

function llmHosts(secretPresets: Record<string, SecretPreset>): string[] {
  const out: string[] = [];
  for (const s of LLM_SERVICES) out.push(...(secretPresets[s]?.hosts ?? []), ...(LLM_EXTRA[s] ?? []));
  return [...new Set(out)];
}

const REGISTRIES: Record<string, NetworkPreset> = {
  npm: {
    hosts: ["registry.npmjs.org", "registry.yarnpkg.com", "*.npmjs.org", "jsr.io", "nodejs.org"],
    description: "npm, Yarn and JSR registries, and Node.js downloads",
    source: "https://docs.npmjs.com/cli/v10/using-npm/registry",
    checked: CHECKED,
  },
  pypi: {
    hosts: ["pypi.org", "files.pythonhosted.org", "*.pythonhosted.org"],
    description: "the Python Package Index",
    source: "https://warehouse.pypa.io/api-reference/",
    checked: CHECKED,
  },
  crates: {
    hosts: ["crates.io", "static.crates.io", "index.crates.io", "static.rust-lang.org"],
    description: "crates.io and rustup downloads",
    source: "https://doc.rust-lang.org/cargo/reference/registry-index.html",
    checked: CHECKED,
  },
  go: {
    hosts: ["proxy.golang.org", "sum.golang.org", "storage.googleapis.com"],
    description: "the Go module proxy and checksum database (module zips are served from storage.googleapis.com)",
    source: "https://proxy.golang.org/",
    checked: CHECKED,
  },
  maven: {
    hosts: ["repo1.maven.org", "repo.maven.apache.org", "maven.google.com", "dl.google.com", "plugins.gradle.org", "services.gradle.org"],
    description: "Maven Central, Google's Maven repository and the Gradle plugin portal",
    source: "https://maven.apache.org/repository/index.html",
    checked: CHECKED,
  },
  rubygems: {
    hosts: ["rubygems.org", "index.rubygems.org", "*.rubygems.org"],
    description: "RubyGems",
    source: "https://guides.rubygems.org/rubygems-org-api/",
    checked: CHECKED,
  },
  nuget: {
    hosts: ["api.nuget.org", "*.nuget.org"],
    description: "NuGet",
    source: "https://learn.microsoft.com/en-us/nuget/api/overview",
    checked: CHECKED,
  },
  packagist: {
    hosts: ["repo.packagist.org", "packagist.org", "getcomposer.org"],
    description: "Packagist (Composer)",
    source: "https://packagist.org/apidoc",
    checked: CHECKED,
  },
  pub: {
    hosts: ["pub.dev", "storage.googleapis.com"],
    description: "pub.dev (Dart and Flutter)",
    source: "https://dart.dev/tools/pub/custom-package-repositories",
    checked: CHECKED,
  },
  hex: {
    hosts: ["hex.pm", "repo.hex.pm", "builds.hex.pm"],
    description: "Hex (Elixir and Erlang)",
    source: "https://hex.pm/docs/mirrors",
    checked: CHECKED,
  },
  hackage: {
    hosts: ["hackage.haskell.org", "downloads.haskell.org", "get-ghcup.haskell.org"],
    description: "Hackage and GHC downloads",
    source: "https://hackage.haskell.org/",
    checked: CHECKED,
  },
  cpan: {
    hosts: ["cpan.metacpan.org", "fastapi.metacpan.org", "www.cpan.org"],
    description: "CPAN",
    source: "https://www.cpan.org/SITES.html",
    checked: CHECKED,
  },
  conda: {
    hosts: ["conda.anaconda.org", "repo.anaconda.com", "*.anaconda.org"],
    description: "conda channels (anaconda.org, conda-forge)",
    source: "https://docs.anaconda.com/reference/channels/",
    checked: CHECKED,
  },
  apt: {
    hosts: ["deb.debian.org", "security.debian.org", "archive.ubuntu.com", "security.ubuntu.com", "ports.ubuntu.com", "dl-cdn.alpinelinux.org"],
    description: "Debian, Ubuntu and Alpine package mirrors",
    source: "https://www.debian.org/mirror/list",
    checked: CHECKED,
  },
};

/** The built-in presets. `llm-apis` follows `SECRET_PRESETS`. */
export const NETWORK_PRESETS: Readonly<Record<string, NetworkPreset>> = buildPresets(SECRET_PRESETS);

function buildPresets(secretPresets: Record<string, SecretPreset>): Record<string, NetworkPreset> {
  const union = [...new Set(Object.values(REGISTRIES).flatMap((p) => p.hosts))];
  return {
    "package-managers": {
      hosts: union,
      description: `every package registry below (${Object.keys(REGISTRIES).join(", ")}); not github`,
      source: "the union of the registry presets",
      checked: CHECKED,
    },
    ...REGISTRIES,
    github: {
      hosts: ["github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "*.githubusercontent.com", "ghcr.io", "pkg-containers.githubusercontent.com"],
      description: "GitHub: git over HTTPS, the API, archives, release assets and ghcr.io",
      source: "https://api.github.com/meta",
      checked: CHECKED,
    },
    containers: {
      hosts: ["registry-1.docker.io", "auth.docker.io", "production.cloudflare.docker.com", "ghcr.io", "public.ecr.aws", "gcr.io", "mirror.gcr.io", "mcr.microsoft.com", "quay.io"],
      description: "container registries (Docker Hub, GHCR, ECR Public, GCR, MCR, Quay)",
      source: "https://docs.docker.com/desktop/setup/allow-list/",
      checked: CHECKED,
    },
    "llm-apis": {
      hosts: llmHosts(secretPresets),
      description: `LLM APIs: ${LLM_SERVICES.join(", ")} (the secret presets' hosts)`,
      source: "src/core/secrets/bindings.ts SECRET_PRESETS",
      checked: CHECKED,
    },
  };
}

/** The presets a router uses: built-in, then config's additions and replacements, then the broker's secret presets for `llm-apis`. */
export function presetTable(overrides: Record<string, { hosts: string[] }> = {}, secretPresets?: Record<string, SecretPreset>): Record<string, NetworkPreset> {
  const base = secretPresets ? buildPresets(secretPresets) : NETWORK_PRESETS;
  return { ...base, ...overrides };
}

/**
 * The policy with its presets' hosts added to `allow` (once each, in order). Unknown names are an
 * invalid request. `presets` stays on the result as a label; `allow` is what counts.
 */
export function expandPresets(policy: NetworkPolicy, table: Record<string, NetworkPreset> = NETWORK_PRESETS, where = "network"): NetworkPolicy {
  if (!policy.presets?.length) return policy;
  const hosts: string[] = [];
  for (const name of policy.presets) {
    const p = Object.hasOwn(table, name) ? table[name] : undefined;
    if (!p) throw new SandboxRouterError("invalid", `${where}: unknown network preset "${name}" (known: ${Object.keys(table).sort().join(", ")})`);
    hosts.push(...p.hosts);
  }
  const allow = [...new Set([...(policy.allow ?? []), ...hosts])];
  return { ...policy, allow };
}
