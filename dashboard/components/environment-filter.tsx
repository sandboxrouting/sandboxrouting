"use client";

import Link from "next/link";
import type { EnvironmentsView } from "@sandboxrouting/back/api";
import { usePoll } from "@/lib/use-poll";

/** Narrows a list to what was made from one environment ("" for everything). Hidden while there are none. */
export function EnvironmentFilter({ value, onChange }: { value: string; onChange: (name: string) => void }) {
  const list = usePoll<EnvironmentsView>("environments", 60_000);
  const names = list.status === "ready" ? list.data.environments.map((e) => e.name) : [];
  if (!names.length && !value) return null;
  return (
    <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
      Environment
      <select
        className="h-8 rounded-md border border-input bg-background px-2 text-[13px] text-foreground outline-none focus-visible:border-brand focus-visible:ring-2 focus-visible:ring-brand/25"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Any</option>
        {[...new Set(value ? [...names, value] : names)].map((n) => (
          <option key={n} value={n}>
            {n}
          </option>
        ))}
      </select>
    </label>
  );
}

/** `name@version` as a link to the environment's page. */
export function EnvironmentRef({ value }: { value: string | null }) {
  if (!value) return <span className="text-faint">—</span>;
  const name = value.split("@")[0]!;
  return (
    <Link href={`/environments/${name}`} className="font-mono text-[12.5px] underline-offset-2 hover:underline">
      {value}
    </Link>
  );
}
