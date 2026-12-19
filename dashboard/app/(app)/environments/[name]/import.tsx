"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import type { EnvironmentSaved, EnvironmentView } from "@sandboxrouting/back/api";
import { api } from "@/lib/api";
import { specChanges, widening, type Spec } from "@/lib/environment-form";
import { parseImport } from "@/lib/environment-import";
import { Section } from "@/components/view";
import { Button } from "@/components/ui/button";
import { ChangeTable, Widens } from "./diff";

type State =
  | { state: "closed" }
  | { state: "editing"; text: string; error?: string }
  | { state: "reviewing"; text: string; spec: Spec; renamedFrom?: string }
  | { state: "saving"; text: string; spec: Spec }
  | { state: "saved"; version: number; widens: string[] };

/**
 * Import a definition kept in a repository (.sandboxrouting/environment.json): pasted here, shown
 * against the current version with what it would allow, and saved only as a draft. Nobody can use
 * it until a person promotes it in the history below.
 */
export function ImportDraft({ name, base, onSaved }: { name: string; base: EnvironmentView; onSaved: () => void }) {
  const [s, setS] = useState<State>({ state: "closed" });

  async function save(spec: Spec, text: string) {
    setS({ state: "saving", text, spec });
    const out = await api<EnvironmentSaved>(`environments/${name}`, {
      method: "PUT",
      body: { spec, baseVersion: base.currentVersion, draft: true, note: "imported from a repository's .sandboxrouting/environment.json" },
    });
    if (out.ok) {
      setS({ state: "saved", version: out.data.environment.version, widens: out.data.widens });
      return onSaved();
    }
    const f = out.failure;
    const error = f.kind === "http" && f.status === 409 ? "Someone saved a new version meanwhile: reload the page and import again." : f.message;
    setS({ state: "editing", text, error });
  }

  return (
    <Section
      title="Import"
      description="Paste a repository's .sandboxrouting/environment.json to propose it as a draft of this environment."
      action={
        s.state === "closed" || s.state === "saved" ? (
          <Button type="button" variant="outline" onClick={() => setS({ state: "editing", text: "" })}>
            Import
          </Button>
        ) : undefined
      }
    >
      {s.state === "saved" && (
        <p role="status" className="text-[13px] text-brand-ink">
          Saved as draft @{s.version}. Review it below and promote it when it&apos;s right; until then nothing uses it.
          {s.widens.length > 0 && <span className="ml-1 text-warning-ink">It would widen {s.widens.length} thing{s.widens.length === 1 ? "" : "s"}.</span>}
        </p>
      )}
      {(s.state === "editing" || s.state === "saving" || s.state === "reviewing") && (
        <div className="space-y-3">
          <textarea
            aria-label="environment.json"
            className="h-48 w-full rounded-md border bg-background p-3 font-mono text-[12.5px]"
            value={s.text}
            disabled={s.state !== "editing"}
            placeholder={'{\n  "image": "node:22",\n  "setup": { "script": "npm ci" }\n}'}
            onChange={(e) => setS({ state: "editing", text: e.target.value })}
          />
          {s.state === "editing" && s.error && (
            <p role="alert" className="text-[13px] text-critical">
              {s.error}
            </p>
          )}
          {s.state === "reviewing" && (
            <div className="rounded-lg border bg-panel p-4">
              {s.renamedFrom && (
                <p className="mb-2 text-[13px] text-muted-foreground">
                  The file names &quot;{s.renamedFrom}&quot;; it is imported as a draft of {name}.
                </p>
              )}
              <ChangeTable changes={specChanges(base.spec, s.spec)} />
              <Widens widens={widening(base.spec, s.spec)} />
            </div>
          )}
          <div className="flex gap-2">
            {s.state === "editing" && (
              <Button
                type="button"
                onClick={() => {
                  const out = parseImport(s.text, name);
                  setS(out.ok ? { state: "reviewing", text: s.text, spec: out.spec, ...(out.renamedFrom ? { renamedFrom: out.renamedFrom } : {}) } : { state: "editing", text: s.text, error: out.message });
                }}
              >
                Review
              </Button>
            )}
            {(s.state === "reviewing" || s.state === "saving") && (
              <Button type="button" disabled={s.state === "saving"} onClick={() => void save(s.spec, s.text)}>
                {s.state === "saving" && <Loader2 className="animate-spin" />} Save as draft
              </Button>
            )}
            <Button type="button" variant="ghost" disabled={s.state === "saving"} onClick={() => setS(s.state === "reviewing" ? { state: "editing", text: s.text } : { state: "closed" })}>
              {s.state === "reviewing" ? "Back" : "Cancel"}
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}
