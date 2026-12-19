// The broker's certificate authority, for its forward proxy (docs/brokered-secrets.md, "Forward
// proxy"): a CONNECT to a host a brokered secret is bound to is answered with a leaf certificate
// for that host, signed here, so the broker can add the secret's header on the way out. Only the
// CA's certificate goes in a box; its key never leaves the broker. The same CA signs the proxy's
// own certificate, for `HTTPS_PROXY=https://…` (TLS to the proxy), for whatever name or address a
// box reaches it by.
//
// Node can verify X.509 but not write it, so this writes the little DER it needs by hand: ECDSA
// P-256 keys, SHA-256 signatures, the extensions browsers and OpenSSL's strict mode ask for.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { join } from "node:path";

// ------------------------------------------------------------------ DER

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag: number, ...body: Buffer[]): Buffer => {
  const b = Buffer.concat(body);
  return Buffer.concat([Buffer.from([tag]), len(b.length), b]);
};
const seq = (...items: Buffer[]) => tlv(0x30, ...items);
const set = (...items: Buffer[]) => tlv(0x31, ...items);
const explicit = (n: number, inner: Buffer) => tlv(0xa0 + n, inner);
const octets = (b: Buffer) => tlv(0x04, b);
const bits = (b: Buffer) => tlv(0x03, Buffer.from([0]), b);
const bool = (v: boolean) => tlv(0x01, Buffer.from([v ? 0xff : 0]));
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));

function integer(b: Buffer): Buffer {
  let v = b;
  while (v.length > 1 && v[0] === 0 && (v[1]! & 0x80) === 0) v = v.subarray(1);
  if (v[0]! & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return tlv(0x02, v);
}

function oid(dotted: string): Buffer {
  const parts = dotted.split(".").map(Number);
  const out: number[] = [40 * parts[0]! + parts[1]!];
  for (const p of parts.slice(2)) {
    const chunk: number[] = [p & 0x7f];
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift(0x80 | (v & 0x7f));
    out.push(...chunk);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d: Date): Buffer {
  const p = (n: number) => String(n).padStart(2, "0");
  const y = d.getUTCFullYear();
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  // UTCTime through 2049, GeneralizedTime after (RFC 5280 4.1.2.5).
  return y < 2050 ? tlv(0x17, Buffer.from(`${p(y % 100)}${rest}`)) : tlv(0x18, Buffer.from(`${y}${rest}`));
}

const name = (cn: string) => seq(set(seq(oid("2.5.4.10"), utf8("sandboxrouting"))), set(seq(oid("2.5.4.3"), utf8(cn.slice(0, 64)))));
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));
const ext = (id: string, critical: boolean, value: Buffer) => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));

function ipBytes(ip: string): Buffer {
  if (isIP(ip) === 4) return Buffer.from(ip.split(".").map(Number));
  // Expand :: and an embedded IPv4 tail.
  let s = ip;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const b = v4[1]!.split(".").map(Number);
    s = s.slice(0, -v4[1]!.length) + `${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
  }
  const [head, tail] = s.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(8 - h.length - t.length).fill("0"), ...t];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || "0", 16), i * 2));
  return out;
}

/** The SHA-1 of a key's subjectPublicKey bits (RFC 5280 4.2.1.2, method 1). */
function keyId(spki: Buffer): Buffer {
  // SPKI = SEQUENCE { AlgorithmIdentifier, BIT STRING }: the bit string's content, after its unused-bits byte.
  const pub = createPublicKey({ key: spki, format: "der", type: "spki" }).export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(pub.x!, "base64url"), Buffer.from(pub.y!, "base64url")]);
  return createHash("sha1").update(point).digest();
}

interface CertInput {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signer: KeyObject;
  issuerKeyId: Buffer;
  notBefore: Date;
  notAfter: Date;
  ca: boolean;
  /** Names and addresses (subjectAltName), for a leaf. */
  sans?: string[];
}

function certificate(c: CertInput): string {
  const spki = c.publicKey.export({ format: "der", type: "spki" });
  const exts = [
    ext("2.5.29.19", true, c.ca ? seq(bool(true), integer(Buffer.from([0]))) : seq()),
    // keyCertSign + cRLSign for the CA; digitalSignature for a leaf.
    ext("2.5.29.15", true, c.ca ? tlv(0x03, Buffer.from([1, 0x06])) : tlv(0x03, Buffer.from([7, 0x80]))),
    ext("2.5.29.14", false, octets(keyId(spki))),
    ext("2.5.29.35", false, seq(tlv(0x80, c.issuerKeyId))),
  ];
  if (!c.ca) {
    exts.push(ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))));
    const alt = (c.sans ?? []).map((s) => (isIP(s) ? tlv(0x87, ipBytes(s)) : tlv(0x82, Buffer.from(s, "ascii"))));
    exts.push(ext("2.5.29.17", false, seq(...alt)));
  }
  const serial = randomBytes(16);
  serial[0]! &= 0x7f;
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    name(c.issuer),
    seq(time(c.notBefore), time(c.notAfter)),
    name(c.subject),
    spki,
    explicit(3, seq(...exts)),
  );
  const sig = sign("sha256", tbs, c.signer);
  const der = seq(tbs, ECDSA_SHA256, bits(sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "")}\n-----END CERTIFICATE-----\n`;
}

// ------------------------------------------------------------------ the CA

const CA_NAME = "sandboxrouting broker CA";
const CA_YEARS = 10;
const LEAF_DAYS = 30;
const HOUR = 3600_000;

export interface CaMaterial {
  /** PEM. */
  cert: string;
  /** PEM (PKCS#8). */
  key: string;
}

/** A new CA: a P-256 key and a self-signed certificate valid for ten years. */
export function generateCa(now = Date.now()): CaMaterial {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const cert = certificate({
    subject: CA_NAME,
    issuer: CA_NAME,
    publicKey,
    signer: privateKey,
    issuerKeyId: keyId(spki),
    notBefore: new Date(now - HOUR),
    notAfter: new Date(now + CA_YEARS * 365 * 24 * HOUR),
    ca: true,
  });
  return { cert, key: privateKey.export({ format: "pem", type: "pkcs8" }) as string };
}

/** A CA that mints leaf certificates, cached per name until a day before they lapse. */
export class CertificateAuthority {
  readonly cert: string;
  private readonly key: KeyObject;
  private readonly keyId: Buffer;
  private readonly notAfter: number;
  private readonly leafPublic: KeyObject;
  private readonly leafKeyPem: string;
  private readonly cache = new Map<string, { cert: string; until: number }>();

  constructor(
    material: CaMaterial,
    private readonly now: () => number = Date.now,
  ) {
    this.cert = material.cert;
    this.key = createPrivateKey(material.key);
    const x = new X509Certificate(material.cert);
    if (!x.ca) throw new Error("the broker's CA certificate isn't a CA");
    if (!x.checkPrivateKey(this.key)) throw new Error("the broker's CA key doesn't match its certificate");
    this.keyId = keyId(x.publicKey.export({ format: "der", type: "spki" }));
    this.notAfter = Date.parse(x.validTo);
    // One key for every leaf: what matters is who signed the certificate, and that never changes.
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    this.leafPublic = pair.publicKey;
    this.leafKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }) as string;
  }

  /** The leaves' private key (PEM), for a TLS server's `key` beside `leaf()`. */
  get leafKey(): string {
    return this.leafKeyPem;
  }

  /** A leaf certificate (PEM) for a host name or an IP address, valid for 30 days (or to the CA's end). */
  leaf(host: string): string {
    const h = host.toLowerCase().replace(/^\[|\]$/g, "");
    const now = this.now();
    const hit = this.cache.get(h);
    if (hit && hit.until - 24 * HOUR > now) return hit.cert;
    const until = Math.min(now + LEAF_DAYS * 24 * HOUR, this.notAfter);
    const cert = certificate({
      subject: h,
      issuer: CA_NAME,
      publicKey: this.leafPublic,
      signer: this.key,
      issuerKeyId: this.keyId,
      notBefore: new Date(now - HOUR),
      notAfter: new Date(until),
      ca: false,
      sans: [h],
    });
    if (this.cache.size > 10_000) this.cache.clear();
    this.cache.set(h, { cert, until });
    return cert;
  }
}

/**
 * The CA kept in `dir` (`ca.crt`, `ca.key` with mode 0600), made there the first time. Restarting
 * the broker keeps it, so boxes that trust it keep trusting the proxy.
 */
export async function loadOrCreateCa(dir: string): Promise<CaMaterial> {
  const certPath = join(dir, "ca.crt");
  const keyPath = join(dir, "ca.key");
  try {
    const [cert, key] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath, "utf8")]);
    return { cert, key };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const m = generateCa();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(keyPath, m.key, { mode: 0o600, flag: "wx" });
  await chmod(keyPath, 0o600);
  await writeFile(certPath, m.cert, { mode: 0o644, flag: "wx" });
  return m;
}
