"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Package } from "lucide-react";
import type { EnvironmentScope, EnvironmentsView, SandboxesView } from "@sandboxrouting/back/api";
import { usePoll } from "@/lib/use-poll";
import { ENVIRONMENT_NAME } from "@/lib/environment-form";
import { EmptyState, Freshness, Loaded, PageHeader, TableSkeleton } from "@/components/view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { relative } from "@/lib/format";

export default function Environments() {
  const view = usePoll<EnvironmentsView>("environments", 30_000);
  const live = usePoll<SandboxesView>("sandboxes?view=live&limit=500", 30_000);
  // Live boxes per environment name (every version), from the boxes' own records.
  const boxes = new Map<string, number>();
  if (live.status === "ready") {
    for (const s of live.data.sandboxes) {
      const name = s.environment?.split("@")[0];
      if (name) boxes.set(name, (boxes.get(name) ?? 0) + 1);
    }
  }
  return (
    <>
      <PageHeader
        title="Environments"
        description="A named, versioned box: what it starts from, what it may reach, the variables and secrets it gets, repositories and files, and a setup script run before anyone uses it. Ask for one by name (environment: &quot;python-ci&quot;) and the router makes it on whichever provider it routes to, or says why a provider can't."
      >
        <Freshness view={view} onRetry={view.refresh} />
      </PageHeader>
      <Loaded view={view} skeleton={<TableSkeleton rows={4} cols={6} />}>
        {(d) => {
          const now = Date.parse(d.now);
          return (
            <>
              {d.mayEdit && <NewEnvironment taken={new Set(d.environments.map((e) => e.name))} />}
              {!d.environments.length ? (
                <EmptyState title="No environments yet" icon={Package}>
                  {d.mayEdit ? "Make one above. Router keys can then create boxes from it by name." : "Nothing this key may use."}
                </EmptyState>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Environment</TableHead>
                      <TableHead>Scope</TableHead>
                      <TableHead>Version</TableHead>
                      <TableHead className="text-right">Live boxes</TableHead>
                      <TableHead>Drafts</TableHead>
                      <TableHead>Changed</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {d.environments.map((e) => (
                      <TableRow key={e.name}>
                        <TableCell>
                          <Link href={`/environments/${e.name}`} className="font-mono text-[13px] font-medium underline-offset-4 hover:underline">
                            {e.name}
                          </Link>
                          {e.description && <div className="max-w-[48ch] truncate text-[12px] text-muted-foreground">{e.description}</div>}
                        </TableCell>
                        <TableCell className="text-muted-foreground">{e.scope === "member" ? "Only you" : "Account"}</TableCell>
                        <TableCell>
                          <span className="font-mono text-[12.5px]">@{e.version}</span>
                          <span className="ml-2 font-mono text-[11.5px] text-faint">{e.hash}</span>
                        </TableCell>
                        <TableCell className="text-right">{live.status === "ready" ? (boxes.get(e.name) ?? 0) : "—"}</TableCell>
                        <TableCell>
                          {e.drafts ? (
                            <Link href={`/environments/${e.name}?tab=history`} className="rounded bg-warning-wash px-1.5 py-0.5 text-[12px] font-medium text-warning-ink">
                              {e.drafts} to review
                            </Link>
                          ) : (
                            <span className="text-faint">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-muted-foreground" title={e.updatedAt}>
                          {relative(e.updatedAt, now)} <span className="text-faint">by {e.updatedBy}</span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </>
          );
        }}
      </Loaded>
    </>
  );
}

function NewEnvironment({ taken }: { taken: Set<string> }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [scope, setScope] = useState<EnvironmentScope>("account");
  const trimmed = name.trim();
  const problem = !trimmed ? undefined : !ENVIRONMENT_NAME.test(trimmed) ? "1 to 64 of a-z, 0-9 and -, starting with a letter or digit." : taken.has(trimmed) ? "There is one by that name already." : undefined;
  return (
    <section aria-labelledby="new-environment" className="mb-8 rounded-xl border bg-panel p-5">
      <h2 id="new-environment" className="text-[15px] font-semibold tracking-[-0.01em]">
        New environment
      </h2>
      <form
        className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (!trimmed || problem) return;
          router.push(`/environments/${trimmed}?new=1${scope === "member" ? "&scope=member" : ""}`);
        }}
      >
        <div className="flex-1 space-y-2">
          <Label htmlFor="env-name">Name</Label>
          <Input id="env-name" placeholder="e.g. python-ci" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} aria-invalid={problem ? true : undefined} className="bg-background font-mono" />
        </div>
        <div className="space-y-2">
          <span className="text-[13px] font-medium leading-none">Who may use it</span>
          <Segmented
            label="Scope"
            value={scope}
            onChange={setScope}
            options={[
              { value: "account", label: "The account" },
              { value: "member", label: "Only me" },
            ]}
            className="flex h-9"
          />
        </div>
        <Button type="submit" disabled={!trimmed || Boolean(problem)}>
          Set it up
        </Button>
      </form>
      {problem && (
        <p role="alert" className="mt-2 text-[12.5px] text-critical">
          {problem}
        </p>
      )}
      <p className="mt-2 text-[12.5px] text-muted-foreground">&quot;Only me&quot; needs a GitHub sign-in: it belongs to you, and neither router keys nor other members see it.</p>
    </section>
  );
}
