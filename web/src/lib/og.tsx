// Open Graph images, rendered at build time with next/og. One layout for every page: the title
// large, one line under it, and the mark. Albert Sans is fetched once at build; without network
// the image falls back to next/og's own font rather than failing the build.
//
// The static export draws every card at once. next/og keeps its font parser and resvg on one
// instance per process, and a second card starting before the first has finished makes that
// parser throw ("reading 'split'") and fails the build. Cards wait their turn. Each one also
// gets its own copy of the font bytes, because the parser keeps the buffer it was given.

import { ImageResponse } from "next/og";

export const OG_SIZE = { width: 1200, height: 630 };

let font: Promise<ArrayBuffer | undefined> | undefined;
let queue: Promise<unknown> = Promise.resolve();

/** TrueType, OpenType, or the older Mac TrueType tags. Anything else is not a font. */
function isFont(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 12) return false;
  const tag = String.fromCharCode(...new Uint8Array(buf, 0, 4));
  return tag === "\u0000\u0001\u0000\u0000" || tag === "true" || tag === "OTTO" || tag === "typ1";
}

function albertSans(): Promise<ArrayBuffer | undefined> {
  font ??= (async () => {
    try {
      // Without a browser user agent, Google Fonts serves TrueType, which next/og can read.
      const css = await (await fetch("https://fonts.googleapis.com/css2?family=Albert+Sans:wght@600")).text();
      const url = /src: url\((https:[^)]+)\) format\('(truetype|opentype)'\)/.exec(css)?.[1];
      if (!url) return undefined;
      const buf = await (await fetch(url)).arrayBuffer();
      return isFont(buf) ? buf : undefined;
    } catch {
      return undefined;
    }
  })();
  return font;
}

function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function card(title: string, line: string, accent: boolean, family: string | undefined) {
  const ink = "#0b0b0a";
  const green = "#17b057";
  return (
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", background: accent ? green : "#ffffff", padding: 72, fontFamily: family, color: ink }}>
      <div style={{ display: "flex", alignItems: "center", gap: 18, fontSize: 34, letterSpacing: "-0.03em" }}>
        <svg width="44" height="44" viewBox="0 0 24 24">
          <circle cx="3.5" cy="12" r="2.5" fill={ink} />
          <path d="M6 12h4M10 12V4.5h4M10 12v7.5h4" stroke={ink} strokeWidth="2" fill="none" />
          <rect x="15" y="2" width="7" height="5" fill={ink} />
          <rect x="15" y="9.5" width="7" height="5" fill={accent ? "#ffffff" : green} />
          <rect x="15" y="17" width="7" height="5" fill={ink} />
        </svg>
        sandboxrouting
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
        <div style={{ fontSize: title.length > 34 ? 76 : 96, lineHeight: 1, letterSpacing: "-0.04em", maxWidth: 1000 }}>{title}</div>
        <div style={{ fontSize: 32, lineHeight: 1.3, maxWidth: 980 }}>{line}</div>
      </div>
    </div>
  );
}

async function draw(title: string, line: string, accent: boolean, data: ArrayBuffer | undefined): Promise<Response> {
  const res = new ImageResponse(card(title, line, accent, data ? "Albert Sans" : undefined), {
    ...OG_SIZE,
    fonts: data ? [{ name: "Albert Sans", data, weight: 600, style: "normal" }] : undefined,
  });
  const bytes = await res.arrayBuffer();
  return new Response(bytes, { status: res.status, headers: res.headers });
}

export async function ogImage({ title, line, accent = false }: { title: string; line: string; accent?: boolean }) {
  return oneAtATime(async () => {
    const shared = await albertSans();
    const data = shared && isFont(shared) ? shared.slice(0) : undefined;
    try {
      return await draw(title, line, accent, data);
    } catch (err) {
      // The build only shows "at ignore-listed frames": print where it came from.
      console.error(`og: drawing "${title}" ${data ? `with Albert Sans (${data.byteLength} bytes)` : "with the built-in font"} failed:`, err instanceof Error ? err.stack : err);
      // A bad download, or a glyph the fetched file can't draw. The built-in font still can.
      if (!data) throw err;
      try {
        return await draw(title, line, accent, undefined);
      } catch (again) {
        console.error(`og: drawing "${title}" with the built-in font failed too:`, again instanceof Error ? again.stack : again);
        throw again;
      }
    }
  });
}
