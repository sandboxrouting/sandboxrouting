"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Loader2, TriangleAlert } from "lucide-react";
import type { ApiError, EnvironmentDeleted, EnvironmentSaved, EnvironmentScope, EnvironmentView } from "@sandboxrouting/back/api";
import { api, type Failure } from "@/lib/api";
import { ENVIRONMENT_NAME, emptyForm, formFromSpec, specChanges, specFromForm, widening, type EnvironmentForm, type FieldError, type Spec, type SpecChange } from "@/lib/environment-form";
import { ErrorState, PageHeader, TableSkeleton } from "@/components/view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { DefinitionForm } from "./definition-form";
import { Compatibility } from "./compatibility";
import { History } from "./history";
import { Builds } from "./builds";
import { ImportDraft } from "./import";
import { ChangeTable, Widens } from "./diff";

type Tab = "definition" | "compatibility" | "builds" | "history";

/**
 * The editor's lifecycle. The form is loaded once and then belongs to the person (no background
 * refresh overwrites what they type). `base` is what was loaded, null for a name with nothing
 * saved; a save is a compare-and-set on its current version, and a 409 shows what changed meanwhile.
 */
type Page =
  | { state: "loading" }
  | { state: "failed"; failure: Failure }
  /** Nothing saved under this name, and the person didn't come to make it (a link to one deleted, or another person's own). */
  | { state: "missing" }
  | { state: "ready"; base: EnvironmentView | null; form: EnvironmentForm; errors: FieldError[]; save: Save };

type Save =
  | { state: "idle" }
  /** The save dialog: what changes, what it widens, a note, draft or not. */
  | { state: "confirming"; spec: Spec; changes: SpecChange[]; widens: string[]; note: string; draft: boolean }
  | { state: "saving" }
  | { state: "saved"; message: string; widens: string[] }
  /** Someone saved meanwhile: how it stands now, and the definition this person was saving. */
  | { state: "conflict"; current: EnvironmentView; mine: Spec }
  | { state: "confirm-delete" }
  | { state: "failed"; message: string };

export function EnvironmentClient({ name, initialTab, newScope, isNew }: { name: string; initialTab: Tab; newScope: EnvironmentScope; isNew: boolean }) {
  const router = useRouter();
  const [tab, setTab] = useState<Tab>(initialTab);
  const [page, setPage] = useState<Page>({ state: "loading" });
  const gen = useRef(0);
  /** Bumped when an import saves a draft, so the history below reloads. */
  const [historyKey, setHistoryKey] = useState(0);

  async function load() {
    const mine = ++gen.current;
    setPage({ state: "loading" });
    const out = await api<EnvironmentView>(`environments/${name}`);
    if (mine !== gen.current) return;
    if (out.ok) return setPage({ state: "ready", base: out.data, form: formFromSpec(out.data.spec), errors: [], save: { state: "idle" } });
    if (out.failure.kind === "http" && out.failure.status === 404) {
      // The editor for a new one only when asked for (the list's "New environment", ?new=1).
      if (!isNew) return setPage({ state: "missing" });
      return setPage({ state: "ready", base: null, form: emptyForm(), errors: [], save: { state: "idle" } });
    }
    setPage({ state: "failed", failure: out.failure });
  }

  useEffect(() => {
    // Loads once per name; load() guards against an older answer arriving late.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name]);

  if (!ENVIRONMENT_NAME.test(name)) {
    return (
      <>
        <Header name={name} />
        <p className="text-sm text-critical">&quot;{name}&quot; isn&apos;t an environment name.</p>
      </>
    );
  }
  if (page.state === "loading")
    return (
      <>
        <Header name={name} />
        <TableSkeleton rows={8} cols={3} />
      </>
    );
  if (page.state === "missing")
    return (
      <>
        <Header name={name} missing />
        <p className="text-sm text-muted-foreground">
          There&apos;s no environment named <span className="font-mono text-foreground">{name}</span> that you can see: it may have been deleted, or be another person&apos;s own.
        </p>
        <div className="mt-4 flex gap-2">
          <Button variant="outline" asChild>
            <Link href="/environments">All environments</Link>
          </Button>
          <Button onClick={() => setPage({ state: "ready", base: null, form: emptyForm(), errors: [], save: { state: "idle" } })}>Create {name}</Button>
        </div>
      </>
    );
  if (page.state === "failed")
    return (
      <>
        <Header name={name} />
        <ErrorState failure={page.failure} retrying={false} onRetry={() => void load()} />
      </>
    );

  const { base, form, errors, save } = page;
  const busy = save.state === "saving";
  const setForm = (f: EnvironmentForm) => setPage({ ...page, form: f, save: save.state === "saving" ? save : { state: "idle" } });
  /** The definition the form describes, or its errors shown next to their fields. */
  const built = () => {
    const out = specFromForm(base?.spec ?? { name }, form);
    if (!out.ok) {
      setPage({ ...page, errors: out.errors, save: { state: "failed", message: `${out.errors.length} field${out.errors.length === 1 ? " needs" : "s need"} fixing; each is marked above.` } });
      return undefined;
    }
    return { ...out.spec, name };
  };

  function review(against: EnvironmentView | null = base, mine?: Spec) {
    if (page.state !== "ready") return;
    const spec = mine ?? built();
    if (!spec) return;
    const before = against?.spec;
    setPage({
      ...page,
      base: against,
      errors: [],
      save: { state: "confirming", spec, changes: specChanges(before ?? {}, spec), widens: widening(before, spec), note: "", draft: false },
    });
  }

  async function submit(c: Extract<Save, { state: "confirming" }>) {
    if (page.state !== "ready") return;
    setPage({ ...page, save: { state: "saving" } });
    const body = { spec: c.spec, baseVersion: base?.currentVersion ?? 0, ...(base ? {} : { scope: newScope }), ...(c.note.trim() ? { note: c.note.trim() } : {}), ...(c.draft ? { draft: true } : {}) };
    const out = await api<EnvironmentSaved>(`environments/${name}`, { method: "PUT", body });
    if (out.ok) {
      const env = out.data.environment;
      if (env.status === "draft") {
        // A draft changes nothing anyone uses: the form keeps the published version.
        setPage({ ...page, save: { state: "saved", message: `Saved as draft @${env.version}. Promote it from History once it's reviewed.`, widens: out.data.widens } });
        return;
      }
      const message = out.data.outcome === "unchanged" ? "Nothing changed: this is the current version already." : `Saved as version @${env.version}. Boxes made from now on use it; boxes already made keep theirs.`;
      setPage({ state: "ready", base: env, form: formFromSpec(env.spec), errors: [], save: { state: "saved", message, widens: out.data.widens } });
      if (!base) router.replace(`/environments/${name}`);
      return;
    }
    const f = out.failure;
    if (f.kind === "http" && f.status === 409) {
      const current = (f.body as ApiError["error"] | undefined)?.environment;
      if (current) return setPage({ ...page, save: { state: "conflict", current, mine: c.spec } });
      return setPage({ ...page, save: { state: "failed", message: `Not saved. ${f.message}` } });
    }
    setPage({ ...page, save: { state: "failed", message: `Not saved. ${f.message}` } });
  }

  async function remove() {
    if (page.state !== "ready" || !base) return;
    setPage({ ...page, save: { state: "saving" } });
    const out = await api<EnvironmentDeleted>(`environments/${name}?baseVersion=${base.currentVersion}`, { method: "DELETE" });
    if (out.ok) return router.push("/environments");
    const current = out.failure.kind === "http" && out.failure.status === 409 ? (out.failure.body as ApiError["error"] | undefined)?.environment : undefined;
    if (current) return setPage({ ...page, save: { state: "conflict", current, mine: base.spec } });
    setPage({ ...page, save: { state: "failed", message: `Not deleted. ${out.failure.message}` } });
  }

  return (
    <>
      <Header name={name} base={base} />
      {!base && (
        <div role="status" className="mb-6 rounded-lg border bg-panel px-4 py-3 text-[13px] text-muted-foreground">
          Nothing is saved under this name yet. Fill in what the box needs and save: that makes version 1{newScope === "member" ? ", yours only" : ""}.
        </div>
      )}
      <div className="mb-6">
        <Segmented
          label="View"
          value={tab}
          onChange={setTab}
          options={[
            { value: "definition", label: "Definition" },
            { value: "compatibility", label: "Compatibility" },
            ...(base ? [{ value: "builds" as const, label: "Builds" }, { value: "history" as const, label: "History" }] : []),
          ]}
        />
      </div>

      {tab === "definition" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!busy) review();
          }}
        >
          <DefinitionForm form={form} errors={errors} disabled={busy} onChange={setForm} />
          <SaveBar
            save={save}
            base={base}
            busy={busy}
            onCancel={() => setPage({ ...page, save: { state: "idle" } })}
            onConfirm={(c) => void submit(c)}
            onChangeConfirm={(c) => setPage({ ...page, save: c })}
            onDelete={() => setPage({ ...page, save: { state: "confirm-delete" } })}
            onDeleteConfirmed={() => void remove()}
            onRebase={(current, mine) => review(current, mine)}
            onLoadTheirs={(current) => setPage({ state: "ready", base: current, form: formFromSpec(current.spec), errors: [], save: { state: "idle" } })}
          />
        </form>
      )}
      {tab === "compatibility" && <Compatibility name={name} draft={() => built()} />}
      {tab === "builds" && base && <Builds name={name} />}
      {tab === "history" && base && (
        <>
          <ImportDraft name={name} base={base} onSaved={() => setHistoryKey((k) => k + 1)} />
          <History key={historyKey} name={name} onChanged={() => void load()} />
        </>
      )}
    </>
  );
}

function Header({ name, base, missing }: { name: string; base?: EnvironmentView | null; missing?: boolean }) {
  return (
    <>
      <Link href="/environments" className="mb-3 inline-flex items-center gap-1.5 text-[13px] text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-3.5" /> Environments
      </Link>
      <PageHeader
        title={name}
        description={
          base ? (
            <>
              Version <span className="font-mono text-foreground">@{base.currentVersion}</span> <span className="font-mono text-faint">{base.hash}</span> · {base.scope === "member" ? "only you" : "the whole account"} · saved by {base.createdBy}. A box asks for it as{" "}
              <code className="font-mono text-[12.5px] text-foreground">environment: &quot;{name}&quot;</code>, or pins <code className="font-mono text-[12.5px] text-foreground">{name}@{base.currentVersion}</code>.
            </>
          ) : missing ? (
            "Not found."
          ) : (
            "A new environment."
          )
        }
      />
    </>
  );
}

function SaveBar({
  save,
  base,
  busy,
  onCancel,
  onConfirm,
  onChangeConfirm,
  onDelete,
  onDeleteConfirmed,
  onRebase,
  onLoadTheirs,
}: {
  save: Save;
  base: EnvironmentView | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (c: Extract<Save, { state: "confirming" }>) => void;
  onChangeConfirm: (c: Extract<Save, { state: "confirming" }>) => void;
  onDelete: () => void;
  onDeleteConfirmed: () => void;
  onRebase: (current: EnvironmentView, mine: Spec) => void;
  onLoadTheirs: (current: EnvironmentView) => void;
}) {
  if (save.state === "confirming") {
    return (
      <div role="dialog" aria-labelledby="save-title" className="sticky bottom-4 mt-10 rounded-xl border bg-background p-5 shadow-[0_8px_30px_rgba(11,11,11,0.12)]">
        <h3 id="save-title" className="text-[15px] font-semibold">
          {base ? `Save over version @${base.currentVersion}` : "Save version 1"}
        </h3>
        {save.changes.length === 0 ? (
          <p className="mt-2 text-[13px] text-muted-foreground">No field changed.</p>
        ) : (
          <div className="mt-3 max-h-64 overflow-y-auto">
            <ChangeTable changes={save.changes} />
          </div>
        )}
        <Widens widens={save.widens} fresh={!base} />
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-1.5">
            <Label htmlFor="save-note">Note (optional)</Label>
            <Input id="save-note" value={save.note} maxLength={500} placeholder="Why, for the history" onChange={(e) => onChangeConfirm({ ...save, note: e.target.value })} />
          </div>
          {base && (
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" checked={save.draft} onChange={(e) => onChangeConfirm({ ...save, draft: e.target.checked })} />
              Save as a draft to review first
            </label>
          )}
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={onCancel}>
              Back
            </Button>
            <Button type="button" onClick={() => onConfirm(save)}>
              {save.draft ? "Save draft" : "Save"}
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (save.state === "conflict") {
    const meanwhile = specChanges(base?.spec ?? {}, save.current.spec);
    return (
      <div role="alert" className="mt-10 rounded-xl border border-warning-ink/30 bg-warning-wash p-5">
        <h3 className="flex items-center gap-2 text-[15px] font-semibold text-warning-ink">
          <TriangleAlert className="size-4" /> Not saved: someone saved version @{save.current.currentVersion} since you loaded @{base?.currentVersion ?? 0}
        </h3>
        <p className="mt-1 text-[13px] text-foreground/80">What changed meanwhile ({save.current.createdBy}):</p>
        <div className="mt-2 max-h-64 overflow-y-auto rounded-md bg-background p-2">
          <ChangeTable changes={meanwhile} />
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button type="button" onClick={() => onRebase(save.current, save.mine)}>
            Review mine against @{save.current.currentVersion}
          </Button>
          <Button type="button" variant="outline" onClick={() => onLoadTheirs(save.current)}>
            Discard mine, load @{save.current.currentVersion}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-10 flex flex-wrap items-center gap-3">
      <Button type="submit" disabled={busy}>
        {busy && <Loader2 className="animate-spin" />}
        {busy ? "Saving…" : "Review and save"}
      </Button>
      {base && save.state !== "confirm-delete" && (
        <Button type="button" variant="outline" disabled={busy} onClick={onDelete}>
          Delete
        </Button>
      )}
      {save.state === "confirm-delete" && (
        <span className="inline-flex items-center gap-2">
          <span className="text-[13px] text-muted-foreground">Delete? Boxes made from it keep running; nothing new can use it.</span>
          <Button type="button" size="sm" variant="destructive" onClick={onDeleteConfirmed}>
            Delete
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Keep
          </Button>
        </span>
      )}
      {save.state === "saved" && (
        <span role="status" className="text-[13px] text-brand-ink">
          {save.message}
          {save.widens.length > 0 && <span className="ml-1 text-warning-ink">It widened {save.widens.length} thing{save.widens.length === 1 ? "" : "s"}; see History.</span>}
        </span>
      )}
      {save.state === "failed" && (
        <span role="alert" className="text-[13px] text-critical">
          {save.message}
        </span>
      )}
    </div>
  );
}
