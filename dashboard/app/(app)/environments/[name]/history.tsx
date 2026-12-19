"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { EnvironmentEventsView, EnvironmentSaved, EnvironmentVersionItem, EnvironmentVersionsView, EnvironmentView } from "@sandboxrouting/back/api";
import { api, type Failure } from "@/lib/api";
import { specChanges, widening } from "@/lib/environment-form";
import { dateTime } from "@/lib/format";
import { ErrorState, Section, TableSkeleton } from "@/components/view";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { ChangeTable, Widens } from "./diff";

type Loaded = { versions: EnvironmentVersionsView; events: EnvironmentEventsView; current: EnvironmentView };
type State = { state: "loading" } | { state: "failed"; failure: Failure } | { state: "ready"; data: Loaded };
/** One version opened beside the current one. */
type Open = { state: "none" } | { state: "loading"; version: number } | { state: "open"; view: EnvironmentView } | { state: "failed"; version: number; message: string };
type Promote = { state: "idle" } | { state: "promoting" } | { state: "failed"; message: string };

const ACTION: Record<EnvironmentEventsView["events"][number]["action"], string> = {
  create: "created",
  update: "saved",
  draft: "proposed a draft",
  promote: "promoted",
  delete: "deleted",
};

/**
 * Every version (drafts included, for people who may edit), what each changed against the current
 * one, and the audit log of who did what. A draft is promoted here, as a compare-and-set on the
 * current version like any save.
 */
export function History({ name, onChanged }: { name: string; onChanged: () => void }) {
  const [s, setS] = useState<State>({ state: "loading" });
  const [open, setOpen] = useState<Open>({ state: "none" });
  const [promote, setPromote] = useState<Promote>({ state: "idle" });
  const gen = useRef(0);

  async function load() {
    const mine = ++gen.current;
    const [versions, events, current] = await Promise.all([
      api<EnvironmentVersionsView>(`environments/${name}/versions`),
      api<EnvironmentEventsView>(`environments/${name}/events`),
      api<EnvironmentView>(`environments/${name}`),
    ]);
    if (mine !== gen.current) return;
    const failed = [versions, events, current].find((o) => !o.ok);
    if (failed && !failed.ok) return setS({ state: "failed", failure: failed.failure });
    if (versions.ok && events.ok && current.ok) setS({ state: "ready", data: { versions: versions.data, events: events.data, current: current.data } });
  }

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  async function view(v: EnvironmentVersionItem) {
    setOpen({ state: "loading", version: v.version });
    setPromote({ state: "idle" });
    const out = await api<EnvironmentView>(`environments/${name}?version=${v.version}`);
    setOpen(out.ok ? { state: "open", view: out.data } : { state: "failed", version: v.version, message: out.failure.message });
  }

  async function promoteDraft(version: number, baseVersion: number) {
    setPromote({ state: "promoting" });
    const out = await api<EnvironmentSaved>(`environments/${name}/promote`, { method: "POST", body: { version, baseVersion } });
    if (!out.ok) {
      const message = out.failure.kind === "http" && out.failure.status === 409 ? "Someone saved a newer version meanwhile; the list is reloaded, review it again." : out.failure.message;
      setPromote({ state: "failed", message });
      void load();
      return;
    }
    setPromote({ state: "idle" });
    setOpen({ state: "none" });
    onChanged();
  }

  if (s.state === "loading") return <TableSkeleton rows={4} cols={4} />;
  if (s.state === "failed") return <ErrorState failure={s.failure} retrying={false} onRetry={() => void load()} />;
  const { versions, events, current } = s.data;

  return (
    <>
      <Section title="Versions" description="Every saved version stays, so a box made from @n can always be traced back. Open one to compare it with the current version.">
        <div className="rounded-xl border bg-card px-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Version</TableHead>
                <TableHead>Saved</TableHead>
                <TableHead>By</TableHead>
                <TableHead>Note</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {versions.versions.map((v) => (
                <TableRow key={v.version} className={cn(open.state === "open" && open.view.version === v.version && "bg-muted/50")}>
                  <TableCell className="font-mono text-[12.5px]">
                    @{v.version} <span className="text-faint">{v.hash}</span>
                    {v.current && <span className="ml-2 rounded bg-brand/10 px-1.5 py-0.5 font-sans text-[11px] text-brand-ink">current</span>}
                    {v.status === "draft" && <span className="ml-2 rounded bg-warning/15 px-1.5 py-0.5 font-sans text-[11px] text-warning-ink">draft</span>}
                  </TableCell>
                  <TableCell className="text-[12.5px] text-muted-foreground">{dateTime(v.createdAt)}</TableCell>
                  <TableCell className="text-[12.5px]">{v.createdBy}</TableCell>
                  <TableCell className="max-w-[40ch] truncate text-[12.5px]" title={v.note ?? undefined}>
                    {v.note ?? <span className="text-faint">—</span>}
                  </TableCell>
                  <TableCell>
                    {!v.current && (
                      <Button type="button" variant="outline" size="sm" onClick={() => void view(v)}>
                        {v.status === "draft" ? "Review" : "Compare"}
                      </Button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </Section>

      {open.state === "loading" && (
        <p className="mt-6 flex items-center gap-2 text-[13px] text-muted-foreground">
          <Loader2 className="size-4 animate-spin" /> Loading @{open.version}…
        </p>
      )}
      {open.state === "failed" && (
        <p role="alert" className="mt-6 text-[13px] text-critical">
          @{open.version}: {open.message}
        </p>
      )}
      {open.state === "open" && (
        <Section
          title={open.view.status === "draft" ? `Draft @${open.view.version} against current @${current.version}` : `@${open.view.version} against current @${current.version}`}
          description={open.view.status === "draft" ? `Proposed by ${open.view.createdBy}. Promoting it makes it the version every new box uses.` : "What would change if this version's definition were saved again as the newest."}
          action={
            open.view.status === "draft" ? (
              <Button type="button" onClick={() => void promoteDraft(open.view.version, current.version)} disabled={promote.state === "promoting"}>
                {promote.state === "promoting" && <Loader2 className="animate-spin" />} Promote @{open.view.version}
              </Button>
            ) : undefined
          }
        >
          {promote.state === "failed" && (
            <p role="alert" className="mb-3 text-[13px] text-critical">
              {promote.message}
            </p>
          )}
          <Widens widens={widening(current.spec, open.view.spec)} fresh={false} />
          <div className="mt-3 rounded-xl border bg-card p-3">
            <ChangeTable changes={specChanges(current.spec, open.view.spec)} />
          </div>
        </Section>
      )}

      <Section title="Activity" description="Who changed what, newest first.">
        {events.events.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">Nothing yet.</p>
        ) : (
          <ol className="space-y-3">
            {events.events.map((e) => (
              <li key={e.id} className="rounded-lg border bg-card p-3 text-[13px]">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-medium">{e.actor}</span>
                  <span>{ACTION[e.action]}</span>
                  {e.version !== null && <span className="font-mono">@{e.version}</span>}
                  <span className="ml-auto text-[12px] text-muted-foreground">{dateTime(e.at)}</span>
                </div>
                {e.widens.length > 0 && (
                  <div className="mt-2">
                    <Widens widens={e.widens} fresh={e.action === "create"} />
                  </div>
                )}
                {e.changes.length > 0 && (
                  <details className="mt-2">
                    <summary className="cursor-pointer text-[12px] text-muted-foreground">
                      {e.changes.length} field{e.changes.length === 1 ? "" : "s"} changed
                    </summary>
                    <div className="mt-2">
                      <ChangeTable changes={e.changes} />
                    </div>
                  </details>
                )}
              </li>
            ))}
          </ol>
        )}
      </Section>
    </>
  );
}
