"use client";

import { useState } from "react";
import { Check, Loader2, X } from "lucide-react";
import type { EnvironmentPlanView } from "@sandboxrouting/back/api";
import { api, type Failure } from "@/lib/api";
import { lastCheckText, lastCheckTitle } from "@/lib/environment-checks";
import type { Spec } from "@/lib/environment-form";
import { Section } from "@/components/view";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type State = { state: "idle" } | { state: "invalid" } | { state: "checking" } | { state: "done"; report: EnvironmentPlanView } | { state: "failed"; failure: Failure };

type Row = EnvironmentPlanView["providers"][number];

const startText = (p: Row["plan"]) => (p.start.via === "default" ? "default image" : `${p.start.via}${p.start.ref ? ` ${p.start.ref}` : ""}`);
const networkText = (p: Row["plan"]) => (p.network.mode === "open" ? "open" : `${p.network.mode}, ${p.network.enforcement}${p.network.via ? ` (${p.network.via})` : ""}`);
const setupText = (p: Row["plan"]) => (p.setup.via === "none" ? "—" : `${p.setup.via}${p.setup.detached ? ", detached" : ""}`);

/**
 * How each provider would take the definition in the form (saved or not): per facet, how it is
 * honoured, and why routing would skip the provider. Answered by back with the account's own
 * router, so it reflects the account's providers, keys and policy.
 */
export function Compatibility({ name, draft }: { name: string; draft: () => Spec | undefined }) {
  const [s, setS] = useState<State>({ state: "idle" });
  const [all, setAll] = useState(false);

  async function check() {
    const spec = draft();
    // The fields to fix are marked on the Definition tab.
    if (!spec) return setS({ state: "invalid" });
    setS({ state: "checking" });
    const out = await api<EnvironmentPlanView>(`environments/${name}/plan`, { method: "POST", body: { spec } });
    setS(out.ok ? { state: "done", report: out.data } : { state: "failed", failure: out.failure });
  }

  const report = s.state === "done" ? s.report : undefined;
  const usable = report?.providers.filter((p) => !p.skipped) ?? [];
  // With none usable, every row shows: each says why.
  const rows = report ? (all || !usable.length ? report.providers : usable) : [];

  return (
    <Section
      title="Compatibility"
      description="Which providers could make a box from the definition as it is in the form, and how. Nothing is created."
      action={
        <Button type="button" onClick={() => void check()} disabled={s.state === "checking"}>
          {s.state === "checking" && <Loader2 className="animate-spin" />} {report ? "Check again" : "Check"}
        </Button>
      }
    >
      {s.state === "invalid" && (
        <p role="alert" className="text-[13px] text-critical">
          The definition has fields to fix first; each is marked on the Definition tab.
        </p>
      )}
      {s.state === "failed" && (
        <p role="alert" className="text-[13px] text-critical">
          {s.failure.kind === "http" && s.failure.code === "planner_off" ? "This deployment can't plan routes (no secret store is set up)." : s.failure.message}
        </p>
      )}
      {report && (
        <>
          <p className="mb-3 text-[13px]" aria-live="polite">
            {usable.length
              ? `${usable.length} of ${report.providers.length} providers could make it.`
              : `No provider could make it; each row says why.`}{" "}
            {usable.length > 0 && (
              <label className="ml-3 inline-flex items-center gap-1.5 text-muted-foreground">
                <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show the ones that can&apos;t
              </label>
            )}
          </p>
          {rows.length > 0 && (
            <div className="rounded-xl border bg-card px-3">
              <Table className="[&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow>
                    <TableHead>Provider</TableHead>
                    <TableHead>Starts from</TableHead>
                    <TableHead>Network</TableHead>
                    <TableHead>Setup</TableHead>
                    <TableHead>Repositories</TableHead>
                    <TableHead>Variables</TableHead>
                    <TableHead>Last check</TableHead>
                    <TableHead>Verdict</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.provider}>
                      <TableCell className="font-mono text-[12.5px]">{r.provider}</TableCell>
                      <TableCell className="text-[12.5px]">{startText(r.plan)}</TableCell>
                      <TableCell className="min-w-40 text-[12.5px]">{networkText(r.plan)}</TableCell>
                      <TableCell className="text-[12.5px]">{setupText(r.plan)}</TableCell>
                      <TableCell className="text-[12.5px]">{r.plan.repos.via === "none" ? "—" : r.plan.repos.via}</TableCell>
                      <TableCell className="text-[12.5px]">{r.plan.env.via === "create" ? "at create" : "per command"}</TableCell>
                      <TableCell className={`text-[12.5px] ${r.lastCheck?.downgraded ? "text-critical" : "text-muted-foreground"}`} title={lastCheckTitle(r.lastCheck)}>
                        {lastCheckText(r.lastCheck)}
                      </TableCell>
                      <TableCell className="min-w-56 text-[12.5px]">
                        {r.skipped ? (
                          <span className="flex items-start gap-1 text-critical">
                            <X className="mt-0.5 size-3.5 shrink-0" /> <span className="min-w-0 [overflow-wrap:anywhere]">{r.skipped}</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-brand-ink">
                            <Check className="size-3.5" /> usable
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </>
      )}
    </Section>
  );
}
