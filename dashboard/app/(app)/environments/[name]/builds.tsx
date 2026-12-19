"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import type { EnvironmentBuildView, EnvironmentBuildsView, EnvironmentPrepareView } from "@sandboxrouting/back/api";
import { api, type Failure } from "@/lib/api";
import { bytes, ms, relative } from "@/lib/format";
import { ErrorState, Section, TableSkeleton } from "@/components/view";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

type State = { state: "loading" } | { state: "failed"; failure: Failure } | { state: "ready"; view: EnvironmentBuildsView };
type Prepare = { state: "idle" } | { state: "preparing" } | { state: "done"; report: EnvironmentPrepareView } | { state: "failed"; message: string };

const STATUS: Record<EnvironmentBuildView["status"], { text: string; tone: string }> = {
  queued: { text: "queued", tone: "text-muted-foreground" },
  building: { text: "building", tone: "text-foreground" },
  ready: { text: "ready", tone: "text-brand-ink" },
  stale: { text: "stale", tone: "text-warning-ink" },
  retrying: { text: "failed, retrying", tone: "text-warning-ink" },
  failed: { text: "failed", tone: "text-critical" },
  retired: { text: "retired", tone: "text-faint" },
};

/**
 * The environment's prepared builds on each provider: set up once there, so boxes start from the
 * result instead of running setup again. Statuses are the router's, worked out when back answered.
 * "Prepare now" queues a build per provider; the hosted router's sweep runs queued builds.
 */
export function Builds({ name }: { name: string }) {
  const [s, setS] = useState<State>({ state: "loading" });
  const [prepare, setPrepare] = useState<Prepare>({ state: "idle" });
  const gen = useRef(0);

  async function load() {
    const mine = ++gen.current;
    const out = await api<EnvironmentBuildsView>(`environments/${name}/builds`);
    if (mine !== gen.current) return;
    setS(out.ok ? { state: "ready", view: out.data } : { state: "failed", failure: out.failure });
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  async function prepareNow() {
    setPrepare({ state: "preparing" });
    const out = await api<EnvironmentPrepareView>(`environments/${name}/prepare`, { method: "POST", body: {} });
    if (!out.ok) {
      const f = out.failure;
      const message = f.kind === "http" && f.status === 403 ? "Only an admin can prepare builds." : f.message;
      return setPrepare({ state: "failed", message });
    }
    setPrepare({ state: "done", report: out.data });
    void load();
  }

  const off = s.state === "failed" && s.failure.kind === "http" && s.failure.code === "builds_off";

  return (
    <Section
      title="Prepared builds"
      description="An environment with a setup script is set up once per provider; later boxes start from the result. Builds run in the background, a few at a time."
      action={
        <Button type="button" onClick={() => void prepareNow()} disabled={prepare.state === "preparing" || off}>
          {prepare.state === "preparing" && <Loader2 className="animate-spin" />} Prepare now
        </Button>
      }
    >
      {prepare.state === "done" && (
        <div role="status" className="mb-3 text-[13px]">
          {prepare.report.builds.length ? (
            <p className="text-brand-ink">
              {prepare.report.builds.map((b) => `${b.provider}: ${STATUS[b.status].text}`).join(" · ")}
            </p>
          ) : (
            <p className="text-muted-foreground">
              Nothing was queued{prepare.report.skipped.length ? "." : ": none of the providers routing would use can prepare it. Compatibility shows which could make it."}
            </p>
          )}
          {prepare.report.skipped.length > 0 && (
            <ul className="mt-1 list-disc pl-5 text-muted-foreground">
              {prepare.report.skipped.map((k) => (
                <li key={k.provider}>
                  <span className="font-mono">{k.provider}</span>: {k.reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {prepare.state === "failed" && (
        <p role="alert" className="mb-3 text-[13px] text-critical">
          {prepare.message}
        </p>
      )}
      {s.state === "loading" && <TableSkeleton rows={3} cols={6} />}
      {s.state === "failed" &&
        (off ? (
          <p className="text-[13px] text-muted-foreground">This deployment can&apos;t prepare builds (no secret store is set up).</p>
        ) : (
          <ErrorState failure={s.failure} retrying={false} onRetry={() => void load()} />
        ))}
      {s.state === "ready" &&
        (s.view.builds.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">No builds yet. A box made from this environment queues one; so does Prepare now.</p>
        ) : (
          <div className="rounded-xl border bg-card px-3">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Provider</TableHead>
                  <TableHead>Version</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Size</TableHead>
                  <TableHead>Age</TableHead>
                  <TableHead>Build time</TableHead>
                  <TableHead>Last error</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {s.view.builds.map((b) => (
                  <TableRow key={`${b.provider}/${b.hash}`}>
                    <TableCell className="font-mono text-[12.5px]">{b.provider}</TableCell>
                    <TableCell className="font-mono text-[12.5px]">
                      @{b.version} <span className="text-faint">{b.hash}</span>
                      {b.current && <span className="ml-1.5 rounded bg-brand-wash px-1.5 py-0.5 font-sans text-[11px] text-brand-ink">current</span>}
                    </TableCell>
                    <TableCell className={cn("max-w-[32ch] whitespace-normal text-[12.5px]", STATUS[b.status].tone)}>
                      {STATUS[b.status].text}
                      {b.why && <span className="block text-[11.5px] text-muted-foreground">{b.why}</span>}
                    </TableCell>
                    <TableCell className="text-[12.5px]">{bytes(b.bytes)}</TableCell>
                    <TableCell className="text-[12.5px]" title={b.readyAt ?? b.createdAt}>
                      {relative(b.readyAt ?? b.createdAt, Date.parse(s.view.now))}
                    </TableCell>
                    <TableCell className="text-[12.5px]">{ms(b.buildMs ?? undefined)}</TableCell>
                    <TableCell className="min-w-56 max-w-[40ch] whitespace-normal break-words text-[12.5px] text-critical/90">{b.lastError ?? <span className="text-faint">—</span>}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ))}
    </Section>
  );
}
