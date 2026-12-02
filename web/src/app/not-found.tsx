import type { Metadata } from "next";
import Link from "next/link";

// A missing path is not the homepage. The root layout used to put the homepage canonical on
// this page, and nginx served /404/ and /404.html with status 200, so Google could drop the
// homepage as a soft 404. nginx now answers 404; this page says so too, and names no other URL.
export const metadata: Metadata = {
  title: "Page not found",
  description: "This address isn't a page on sandboxrouting.",
  robots: { index: false, follow: false, googleBot: { index: false, follow: false } },
};

export default function NotFound() {
  return (
    <section className="wrap pt-20 lg:pt-32">
      <h1 className="text-[clamp(2.6rem,1.2rem+5.2vw,5rem)] leading-[0.98] tracking-[-0.035em]">No box at this address</h1>
      <p className="mt-6 max-w-[48ch] text-[19px] leading-relaxed">Every provider refused this one. Try the next in the plan:</p>
      <ul className="mt-6 flex flex-wrap gap-2 text-[16px] font-medium">
        {[
          ["/", "Home"],
          ["/providers/", "Providers"],
          ["/docs/", "Docs"],
          ["/quickstart/", "Quickstart"],
        ].map(([href, label]) => (
          <li key={href}>
            <Link href={href!} className="inline-block bg-tone-1 px-4 py-2.5 hover:bg-tone-2">
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
