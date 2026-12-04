// Replaces every occurrence of some byte strings in a stream with others, including occurrences
// split across chunks. The broker uses it to turn a secret's value back into its placeholder in
// whatever an upstream sends back, so an API that echoes a key (an error message, a key-listing
// endpoint) doesn't hand it to the sandbox.

import { Transform, type TransformCallback } from "node:stream";

export interface Swap {
  from: string;
  to: string;
}

/** Plain-buffer version, for headers and small bodies. */
export function scrubText(text: string, swaps: Swap[]): string {
  let out = text;
  for (const s of ordered(swaps)) if (s.from && out.includes(s.from)) out = out.split(s.from).join(s.to);
  return out;
}

/** Longest first, so a value containing another is replaced whole. */
function ordered(swaps: Swap[]): Swap[] {
  return swaps.filter((s) => s.from.length > 0).sort((a, b) => b.from.length - a.from.length);
}

/**
 * A transform that swaps across chunk boundaries: it holds back the last `longest - 1` bytes of
 * each chunk (the most a match can straddle) and releases them with the next chunk or at the end.
 */
export function scrubStream(swaps: Swap[]): Transform {
  const list = ordered(swaps).map((s) => ({ from: Buffer.from(s.from), to: Buffer.from(s.to) }));
  const keep = Math.max(0, ...list.map((s) => s.from.length)) - 1;
  let tail: Buffer = Buffer.alloc(0);
  const swapAll = (buf: Buffer): Buffer => {
    let out = buf;
    for (const s of list) out = replaceAll(out, s.from, s.to);
    return out;
  };
  return new Transform({
    transform(chunk: Buffer, _enc, cb: TransformCallback) {
      if (!list.length) return cb(null, chunk);
      const all = Buffer.concat([tail, chunk]);
      // Swap first, then hold back the end of the result: a full match never sits in the tail
      // twice, and a partial one at the very end waits for the bytes that complete it.
      const swapped = swapAll(all);
      if (swapped.length <= keep) {
        tail = swapped;
        return cb();
      }
      tail = swapped.subarray(swapped.length - keep);
      cb(null, swapped.subarray(0, swapped.length - keep));
    },
    flush(cb: TransformCallback) {
      cb(null, tail.length ? swapAll(tail) : undefined);
    },
  });
}

function replaceAll(buf: Buffer, from: Buffer, to: Buffer): Buffer {
  let at = buf.indexOf(from);
  if (at < 0) return buf;
  const parts: Buffer[] = [];
  let start = 0;
  while (at >= 0) {
    parts.push(buf.subarray(start, at), to);
    start = at + from.length;
    at = buf.indexOf(from, start);
  }
  parts.push(buf.subarray(start));
  return Buffer.concat(parts);
}
