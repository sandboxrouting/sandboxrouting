"use client";

import { Plus, X } from "lucide-react";
import {
  ENFORCEMENTS,
  ISOLATIONS,
  NETWORK_PRESETS,
  PROTECTIONS,
  SECRET_PRESETS,
  errorFor,
  errorsUnder,
  type EnvironmentForm,
  type FieldError,
} from "@/lib/environment-form";
import { Section } from "@/components/view";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

const select = "h-9 rounded-md border border-input bg-background px-2 text-sm outline-none focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand/25 disabled:opacity-50";

function Field({ id, label, hint, error, children, className }: { id: string; label: string; hint?: string; error?: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("space-y-1.5", className)}>
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} role="alert" className="text-[12px] text-critical">
          {error}
        </p>
      ) : (
        hint && <p className="text-[12px] text-muted-foreground">{hint}</p>
      )}
    </div>
  );
}

function ErrorText({ message }: { message?: string }) {
  return message ? (
    <p role="alert" className="text-[12px] text-critical">
      {message}
    </p>
  ) : null;
}

function RemoveButton({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) {
  return (
    <Button type="button" variant="ghost" size="icon" aria-label={label} onClick={onClick} disabled={disabled} className="size-9 shrink-0">
      <X />
    </Button>
  );
}

function AddButton({ children, onClick, disabled }: { children: React.ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <Button type="button" variant="outline" size="sm" onClick={onClick} disabled={disabled}>
      <Plus /> {children}
    </Button>
  );
}

/** Every field of an environment a person sets by hand, with its error (if any) beside it. */
export function DefinitionForm({ form, errors, disabled, onChange }: { form: EnvironmentForm; errors: FieldError[]; disabled: boolean; onChange: (f: EnvironmentForm) => void }) {
  const set = (f: Partial<EnvironmentForm>) => onChange({ ...form, ...f });
  const err = (field: string) => errorFor(errors, field);
  const invalid = (field: string) => (err(field) ? true : undefined);
  const update = <K extends "templates" | "env" | "secrets" | "repos" | "files">(key: K, i: number, patch: Partial<EnvironmentForm[K][number]>) =>
    set({ [key]: form[key].map((row, j) => (j === i ? { ...row, ...patch } : row)) } as Partial<EnvironmentForm>);
  const removeRow = <K extends "templates" | "env" | "secrets" | "repos" | "files">(key: K, i: number) => set({ [key]: form[key].filter((_, j) => j !== i) } as Partial<EnvironmentForm>);
  const net = form.network;
  const setNet = (n: Partial<EnvironmentForm["network"]>) => set({ network: { ...net, ...n } });
  const setSetup = (s: Partial<EnvironmentForm["setup"]>) => set({ setup: { ...form.setup, ...s } });
  const listErrors = (prefix: string) =>
    errorsUnder(errors, prefix).map((e) => (
      <li key={e.field}>
        line {Number(e.field.split(".").pop()) + 1}: {e.message}
      </li>
    ));

  return (
    <div className="space-y-2">
      <Section title="About">
        <Field id="description" label="Description" hint="Shown in lists and to agents choosing an environment.">
          <Input id="description" value={form.description} maxLength={2000} disabled={disabled} onChange={(e) => set({ description: e.target.value })} />
        </Field>
      </Section>

      <Section title="Start from" description="An OCI image (for providers that run custom images), and per provider a native template, snapshot or blueprint. A provider with neither starts from its default image.">
        <div className="grid gap-4">
          <Field id="image" label="Image" hint="e.g. python:3.12-slim" error={err("image")}>
            <Input id="image" className="font-mono" value={form.image} disabled={disabled} onChange={(e) => set({ image: e.target.value })} />
          </Field>
          <div className="space-y-2">
            <span className="text-[13px] font-medium">Templates per provider</span>
            {form.templates.map((t, i) => (
              <div key={i} className="space-y-1">
                <div className="flex gap-2">
                  <Input aria-label="Provider" placeholder="e2b" className="w-40 font-mono" value={t.provider} aria-invalid={invalid(`templates.${i}.provider`)} disabled={disabled} onChange={(e) => update("templates", i, { provider: e.target.value })} />
                  <Input aria-label="Template" placeholder="template id" className="font-mono" value={t.ref} aria-invalid={invalid(`templates.${i}.ref`)} disabled={disabled} onChange={(e) => update("templates", i, { ref: e.target.value })} />
                  <RemoveButton label="Remove template" disabled={disabled} onClick={() => removeRow("templates", i)} />
                </div>
                <ErrorText message={err(`templates.${i}.provider`) ?? err(`templates.${i}.ref`)} />
              </div>
            ))}
            <AddButton disabled={disabled} onClick={() => set({ templates: [...form.templates, { provider: "", ref: "" }] })}>
              Template
            </AddButton>
          </div>
        </div>
      </Section>

      <Section title="Size and life" description="Defaults for boxes made from it; a request may change them unless they're locked. Empty: the router's default.">
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          {(
            [
              ["cpu", "vCPU"],
              ["memoryMiB", "Memory (MiB)"],
              ["timeoutSec", "Lifetime (s)"],
              ["maxTimeoutSec", "Longest lifetime (s)"],
              ["execTimeoutSec", "Longest command (s)"],
            ] as const
          ).map(([key, label]) => (
            <Field key={key} id={key} label={label} error={err(key)}>
              <Input id={key} inputMode="decimal" value={form[key]} aria-invalid={invalid(key)} disabled={disabled} onChange={(e) => set({ [key]: e.target.value } as Partial<EnvironmentForm>)} />
            </Field>
          ))}
        </div>
      </Section>

      <Section title="Variables" description="Plain values, or 1Password references (op://vault/item/field) resolved just before the box gets them, with the account's 1Password connection. The box sees the value.">
        <div className="space-y-2">
          {form.env.map((p, i) => (
            <div key={i} className="space-y-1">
              <div className="flex gap-2">
                <Input aria-label="Variable" placeholder="NAME" className="w-56 font-mono" value={p.key} aria-invalid={invalid(`env.${i}.key`)} disabled={disabled} onChange={(e) => update("env", i, { key: e.target.value })} />
                <Input aria-label="Value" placeholder="value or op://vault/item/field" className="font-mono" value={p.value} aria-invalid={invalid(`env.${i}.value`)} disabled={disabled} onChange={(e) => update("env", i, { value: e.target.value })} />
                <RemoveButton label="Remove variable" disabled={disabled} onClick={() => removeRow("env", i)} />
              </div>
              <ErrorText message={err(`env.${i}.key`) ?? err(`env.${i}.value`)} />
            </div>
          ))}
          <AddButton disabled={disabled} onClick={() => set({ env: [...form.env, { key: "", value: "" }] })}>
            Variable
          </AddButton>
        </div>
      </Section>

      <Section title="Brokered secrets" description="The box gets a placeholder; the real value is added on the way out, only to the service's hosts. Code in the box never sees it. References only.">
        <div className="space-y-3">
          {form.secrets.map((s, i) => (
            <div key={i} className="space-y-1 rounded-lg border bg-panel p-3">
              <div className="flex flex-wrap gap-2">
                <Input aria-label="Variable" placeholder="OPENAI_API_KEY" className="w-56 font-mono" value={s.name} aria-invalid={invalid(`secrets.${i}.name`)} disabled={disabled} onChange={(e) => update("secrets", i, { name: e.target.value })} />
                <Input aria-label="Reference" placeholder="op://vault/item/field" className="min-w-64 flex-1 font-mono" value={s.ref} aria-invalid={invalid(`secrets.${i}.ref`)} disabled={disabled} onChange={(e) => update("secrets", i, { ref: e.target.value })} />
                <select aria-label="Service" className={select} value={s.preset} disabled={disabled} onChange={(e) => update("secrets", i, { preset: e.target.value })}>
                  <option value="">Hosts below</option>
                  {SECRET_PRESETS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
                <RemoveButton label="Remove secret" disabled={disabled} onClick={() => removeRow("secrets", i)} />
              </div>
              {!s.preset && (
                <Input aria-label="Hosts" placeholder="api.example.com, *.example.com" className="font-mono" value={s.hosts} aria-invalid={invalid(`secrets.${i}.hosts`)} disabled={disabled} onChange={(e) => update("secrets", i, { hosts: e.target.value })} />
              )}
              <ErrorText message={err(`secrets.${i}.name`) ?? err(`secrets.${i}.ref`) ?? err(`secrets.${i}.preset`) ?? err(`secrets.${i}.hosts`)} />
            </div>
          ))}
          <AddButton disabled={disabled} onClick={() => set({ secrets: [...form.secrets, { name: "", ref: "", preset: "", hosts: "" }] })}>
            Secret
          </AddButton>
        </div>
      </Section>

      <Section title="Network" description="What boxes made from it may reach. A request can only narrow this; widening is an edit here, by a person.">
        <div className="space-y-4">
          <Segmented
            label="Network"
            value={net.mode}
            onChange={(mode) => setNet({ mode })}
            options={[
              { value: "open", label: "Open" },
              { value: "limited", label: "Limited" },
              { value: "none", label: "None" },
            ]}
          />
          <ErrorText message={err("network.mode")} />
          {net.mode === "limited" && (
            <>
              <fieldset className="space-y-2">
                <legend className="text-[13px] font-medium">Presets</legend>
                <div className="grid gap-1.5 sm:grid-cols-3">
                  {NETWORK_PRESETS.map((p) => (
                    <label key={p.id} className="flex items-center gap-2 text-[13px]">
                      <input
                        type="checkbox"
                        checked={net.presets.includes(p.id)}
                        disabled={disabled}
                        onChange={(e) => setNet({ presets: e.target.checked ? [...net.presets, p.id] : net.presets.filter((x) => x !== p.id) })}
                      />
                      {p.label}
                    </label>
                  ))}
                </div>
              </fieldset>
              <Field id="allow" label="Allowed hosts" hint="One per line: example.com, *.example.com (any subdomain, not the apex), example.com:8443, 203.0.113.0/24, [2001:db8::1].">
                <Textarea id="allow" rows={5} spellCheck={false} className="font-mono text-[13px]" value={net.allow} aria-invalid={errorsUnder(errors, "network.allow").length ? true : undefined} disabled={disabled} onChange={(e) => setNet({ allow: e.target.value })} />
              </Field>
              {errorsUnder(errors, "network.allow").length > 0 && <ul className="list-disc pl-5 text-[12px] text-critical">{listErrors("network.allow")}</ul>}
              <div className="flex flex-wrap items-end gap-6">
                <Field id="enforcement" label="Weakest enforcement" hint="router (the default) never settles for advisory.">
                  <select id="enforcement" className={select} value={net.minEnforcement} disabled={disabled} onChange={(e) => setNet({ minEnforcement: e.target.value as EnvironmentForm["network"]["minEnforcement"] })}>
                    <option value="">router (default)</option>
                    {ENFORCEMENTS.map((x) => (
                      <option key={x} value={x}>
                        {x}
                      </option>
                    ))}
                  </select>
                </Field>
                <label className="flex items-center gap-2 pb-2 text-[13px]">
                  <input type="checkbox" checked={net.dns} disabled={disabled} onChange={(e) => setNet({ dns: e.target.checked })} />
                  DNS to any resolver
                </label>
              </div>
            </>
          )}
          {net.mode !== "none" && (
            <>
              <Field id="deny" label="Refused hosts" hint="Refused even when open, one per line. 169.254.169.254 is always refused.">
                <Textarea id="deny" rows={2} spellCheck={false} className="font-mono text-[13px]" value={net.deny} aria-invalid={errorsUnder(errors, "network.deny").length ? true : undefined} disabled={disabled} onChange={(e) => setNet({ deny: e.target.value })} />
              </Field>
              {errorsUnder(errors, "network.deny").length > 0 && <ul className="list-disc pl-5 text-[12px] text-critical">{listErrors("network.deny")}</ul>}
            </>
          )}
        </div>
      </Section>

      <Section title="Repositories" description="Put in the box before setup. By default the router fetches a GitHub archive and pushes it, so the box needs no git and never sees the token; via git clones it in the box.">
        <div className="space-y-3">
          {form.repos.map((r, i) => (
            <div key={i} className="space-y-1 rounded-lg border bg-panel p-3">
              <div className="flex flex-wrap gap-2">
                <Input aria-label="Repository URL" placeholder="https://github.com/acme/app" className="min-w-64 flex-1 font-mono" value={r.url} aria-invalid={invalid(`repos.${i}.url`)} disabled={disabled} onChange={(e) => update("repos", i, { url: e.target.value })} />
                <Input aria-label="Ref" placeholder="main" className="w-36 font-mono" value={r.ref} aria-invalid={invalid(`repos.${i}.ref`)} disabled={disabled} onChange={(e) => update("repos", i, { ref: e.target.value })} />
                <Input aria-label="Path in the box" placeholder="path (default: its name)" className="w-48 font-mono" value={r.path} aria-invalid={invalid(`repos.${i}.path`)} disabled={disabled} onChange={(e) => update("repos", i, { path: e.target.value })} />
                <select aria-label="How" className={select} value={r.via} disabled={disabled} onChange={(e) => update("repos", i, { via: e.target.value as "" | "archive" | "git" })}>
                  <option value="">default</option>
                  <option value="archive">archive</option>
                  <option value="git">git</option>
                </select>
                <select aria-label="Token" className={select} value={r.auth} disabled={disabled} onChange={(e) => update("repos", i, { auth: e.target.value })}>
                  <option value="">public</option>
                  {form.secrets
                    .filter((s) => s.name.trim())
                    .map((s) => (
                      <option key={s.name} value={s.name.trim()}>
                        token: {s.name.trim()}
                      </option>
                    ))}
                </select>
                <RemoveButton label="Remove repository" disabled={disabled} onClick={() => removeRow("repos", i)} />
              </div>
              <ErrorText message={err(`repos.${i}.url`) ?? err(`repos.${i}.ref`) ?? err(`repos.${i}.path`) ?? err(`repos.${i}.auth`)} />
            </div>
          ))}
          <AddButton disabled={disabled} onClick={() => set({ repos: [...form.repos, { url: "", ref: "", path: "", via: "", auth: "" }] })}>
            Repository
          </AddButton>
        </div>
      </Section>

      <Section title="Files" description="Written after the repositories, before setup. Relative paths are under $HOME.">
        <div className="space-y-3">
          {form.files.map((f, i) => (
            <div key={i} className="space-y-1 rounded-lg border bg-panel p-3">
              <div className="flex gap-2">
                <Input aria-label="Path" placeholder=".config/app.toml" className="flex-1 font-mono" value={f.path} aria-invalid={invalid(`files.${i}.path`)} disabled={disabled} onChange={(e) => update("files", i, { path: e.target.value })} />
                <Input aria-label="Mode" placeholder="0644" className="w-24 font-mono" value={f.mode} aria-invalid={invalid(`files.${i}.mode`)} disabled={disabled} onChange={(e) => update("files", i, { mode: e.target.value })} />
                <RemoveButton label="Remove file" disabled={disabled} onClick={() => removeRow("files", i)} />
              </div>
              {f.base64 ? (
                <p className="text-[12px] text-muted-foreground">A binary file ({Math.round((f.content.length * 3) / 4)} bytes), kept as it is.</p>
              ) : (
                <Textarea aria-label="Content" rows={4} spellCheck={false} className="font-mono text-[12.5px]" value={f.content} disabled={disabled} onChange={(e) => update("files", i, { content: e.target.value })} />
              )}
              <ErrorText message={err(`files.${i}.path`) ?? err(`files.${i}.mode`)} />
            </div>
          ))}
          <AddButton disabled={disabled} onClick={() => set({ files: [...form.files, { path: "", content: "", mode: "", base64: false }] })}>
            File
          </AddButton>
        </div>
      </Section>

      <Section title="Setup" description="Run once on every new box before it is handed over (bash -euo pipefail), detached, so it may run longer than a provider's limit on one command. If it fails, the box is killed and the create fails with the log's tail.">
        <div className="space-y-4">
          <Field id="script" label="Script">
            <Textarea
              id="script"
              rows={10}
              spellCheck={false}
              className="font-mono text-[12.5px] leading-relaxed"
              placeholder={"pip install -r requirements.txt\npip install -e ."}
              value={form.setup.script}
              disabled={disabled}
              onKeyDown={(e) => {
                // Tab indents, as in a code editor; Escape then Tab leaves the field.
                if (e.key !== "Tab" || e.shiftKey) return;
                e.preventDefault();
                const el = e.currentTarget;
                const { selectionStart: a, selectionEnd: b, value } = el;
                setSetup({ script: `${value.slice(0, a)}  ${value.slice(b)}` });
                requestAnimationFrame(() => el.setSelectionRange(a + 2, a + 2));
              }}
              onChange={(e) => setSetup({ script: e.target.value })}
            />
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field id="cwd" label="Runs in" hint="Default: the first repository, else $HOME.">
              <Input id="cwd" className="font-mono" value={form.setup.cwd} disabled={disabled} onChange={(e) => setSetup({ cwd: e.target.value })} />
            </Field>
            <Field id="setup-timeout" label="Time limit (s)" hint="Default 900." error={err("setup.timeoutSec")}>
              <Input id="setup-timeout" inputMode="numeric" value={form.setup.timeoutSec} aria-invalid={invalid("setup.timeoutSec")} disabled={disabled} onChange={(e) => setSetup({ timeoutSec: e.target.value })} />
            </Field>
            <label className="flex items-center gap-2 pt-6 text-[13px]">
              <input type="checkbox" checked={form.setup.asRoot} disabled={disabled} onChange={(e) => setSetup({ asRoot: e.target.checked })} />
              Run as root where the provider allows
            </label>
          </div>
          <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
            <Field id="ready" label="Ready when" hint="A command polled after setup until it exits 0 (a service is up)." error={err("setup.ready")}>
              <Input id="ready" className="font-mono" placeholder="curl -fs localhost:8000/health" value={form.setup.ready} aria-invalid={invalid("setup.ready")} disabled={disabled} onChange={(e) => setSetup({ ready: e.target.value })} />
            </Field>
            <Field id="ready-timeout" label="Wait up to (s)" error={err("setup.readyTimeoutSec")}>
              <Input id="ready-timeout" inputMode="numeric" value={form.setup.readyTimeoutSec} aria-invalid={invalid("setup.readyTimeoutSec")} disabled={disabled} onChange={(e) => setSetup({ readyTimeoutSec: e.target.value })} />
            </Field>
          </div>
        </div>
      </Section>

      <Section title="Where it may run" description="Floors a request can only raise, and providers it may use.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="isolation" label="Weakest isolation">
            <select id="isolation" className={select} value={form.minIsolation} disabled={disabled} onChange={(e) => set({ minIsolation: e.target.value as EnvironmentForm["minIsolation"] })}>
              <option value="">any</option>
              {ISOLATIONS.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          </Field>
          <Field id="protection" label="Weakest secret protection">
            <select id="protection" className={select} value={form.minSecretProtection} disabled={disabled} onChange={(e) => set({ minSecretProtection: e.target.value as EnvironmentForm["minSecretProtection"] })}>
              <option value="">any</option>
              {PROTECTIONS.map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
            </select>
          </Field>
          <Field id="providers" label="Only these providers" hint="Comma-separated ids; empty: any." error={err("providers")}>
            <Input id="providers" className="font-mono" value={form.providers} aria-invalid={invalid("providers")} disabled={disabled} onChange={(e) => set({ providers: e.target.value })} />
          </Field>
          <Field id="exclude" label="Never these providers" error={err("exclude")}>
            <Input id="exclude" className="font-mono" value={form.exclude} aria-invalid={invalid("exclude")} disabled={disabled} onChange={(e) => set({ exclude: e.target.value })} />
          </Field>
        </div>
      </Section>
    </div>
  );
}
