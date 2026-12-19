"use client";

import { ShieldAlert } from "lucide-react";
import { showValue, type SpecChange } from "@/lib/environment-form";

/** Changed fields, one row each: the field, what it was, what it is. */
export function ChangeTable({ changes }: { changes: SpecChange[] }) {
  if (!changes.length) return <p className="text-[13px] text-muted-foreground">No field changed.</p>;
  return (
    <table className="w-full text-[12.5px]">
      <thead>
        <tr className="text-left text-[11.5px] text-muted-foreground">
          <th className="py-1 pr-3 font-medium">Field</th>
          <th className="py-1 pr-3 font-medium">Was</th>
          <th className="py-1 font-medium">Now</th>
        </tr>
      </thead>
      <tbody>
        {changes.map((c) => (
          <tr key={c.path} className="border-t align-top">
            <td className="py-1.5 pr-3 font-mono">{c.path}</td>
            <td className="max-w-[32ch] break-words py-1.5 pr-3 font-mono text-critical/80 line-through decoration-critical/40">{"before" in c ? showValue(c.before) : <span className="text-faint no-underline">—</span>}</td>
            <td className="max-w-[32ch] break-words py-1.5 font-mono text-brand-ink">{"after" in c ? showValue(c.after) : <span className="text-faint">removed</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** What a version allows that the one before it didn't (for a new one: what it allows at all). */
export function Widens({ widens, fresh = false }: { widens: string[]; fresh?: boolean }) {
  if (!widens.length) return <p className="mt-3 text-[13px] text-brand-ink">{fresh ? "It allows nothing beyond the defaults." : "This allows nothing the current version didn't."}</p>;
  return (
    <div className="mt-3 rounded-lg border border-warning-ink/30 bg-warning-wash px-4 py-3">
      <p className="flex items-center gap-2 text-[13px] font-medium text-warning-ink">
        <ShieldAlert className="size-4" /> {fresh ? "What boxes made from it may do" : "What this allows that the current version didn't"}
      </p>
      <ul className="mt-1.5 list-disc space-y-0.5 pl-5 text-[13px] text-foreground/85">
        {widens.map((w) => (
          <li key={w}>{w}</li>
        ))}
      </ul>
    </div>
  );
}
