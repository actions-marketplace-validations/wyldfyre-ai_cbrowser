/**
 * Public live view: the rules for a /view request that came through a
 * Cloudflare tunnel instead of from this machine.
 *
 * A public view needs three things a loopback one does not:
 *
 * 1. Cloudflare Access in front, checked here as well. Every remote request
 *    must carry a Cloudflare Access token (Cf-Access-Jwt-Assertion) signed by
 *    the team's keys, for this application's audience, unexpired. If the
 *    Access application is ever deleted or loosened, the view key alone does
 *    not open the browser.
 * 2. Nothing but /view. The daemon's other paths are not for the internet.
 * 3. No pages on this machine or a private network. The browser runs on a
 *    server that has services on 127.0.0.1; a remote viewer may not open,
 *    see or drive a page whose host is a loopback, private, link-local or
 *    otherwise non-public address.
 *
 * Configured by the daemon's environment:
 *   CBROWSER_VIEW_PUBLIC_HOST   the public name, e.g. view.example.com
 *   CBROWSER_VIEW_ACCESS_TEAM   the Access team domain, e.g. team.cloudflareaccess.com
 *   CBROWSER_VIEW_ACCESS_AUD    the Access application's audience tag
 * A public host without the other two refuses to start (fail closed).
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */

import { createPublicKey, verify as verifySignature, type JsonWebKey } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { IncomingMessage } from "node:http";
import { allowedEgressAddress } from "../egress.js";

export interface PublicViewConfig {
  /** Lower-case host name, no port. */
  host: string;
  /** Access team domain, no scheme. */
  teamDomain: string;
  /** Access application audience tag. */
  aud: string;
}

/** Read the public-view settings; null when none; throws on a partial set. */
export function publicViewConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PublicViewConfig | null {
  const host = env.CBROWSER_VIEW_PUBLIC_HOST?.trim().toLowerCase();
  if (!host) return null;
  const teamDomain = env.CBROWSER_VIEW_ACCESS_TEAM?.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/+$/, "");
  const aud = env.CBROWSER_VIEW_ACCESS_AUD?.trim();
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error(`CBROWSER_VIEW_PUBLIC_HOST is not a host name: ${host}`);
  if (!teamDomain || !/^[a-z0-9.-]+$/.test(teamDomain) || !aud) {
    throw new Error("A public live view needs Cloudflare Access: set CBROWSER_VIEW_ACCESS_TEAM and CBROWSER_VIEW_ACCESS_AUD as well as CBROWSER_VIEW_PUBLIC_HOST");
  }
  return { host, teamDomain, aud };
}

/**
 * Did this request come from outside? True when its Host is the public name,
 * or when it carries the headers Cloudflare adds to every proxied request (so
 * a tunnel that forwards a different Host still counts as outside).
 */
export function isRemoteRequest(req: IncomingMessage, cfg: PublicViewConfig | null): boolean {
  const h = req.headers;
  if (h["cf-ray"] !== undefined || h["cf-connecting-ip"] !== undefined || h["cf-access-jwt-assertion"] !== undefined || h["x-forwarded-for"] !== undefined) return true;
  if (!cfg) return false;
  const host = (h.host ?? "").toLowerCase().replace(/:443$/, "");
  return host === cfg.host;
}

// --- Cloudflare Access token ------------------------------------------------

type Jwk = JsonWebKey & { kid?: string };
export type JwksFetcher = (url: string) => Promise<{ keys: Jwk[] }>;

const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_S = 60;

const defaultFetcher: JwksFetcher = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`Access keys: HTTP ${r.status}`);
  return (await r.json()) as { keys: Jwk[] };
};

function b64urlJson(part: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export class AccessVerifier {
  private keys = new Map<string, Jwk>();
  private fetchedAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(private cfg: PublicViewConfig, private fetchJwks: JwksFetcher = defaultFetcher, private now: () => number = Date.now) {}

  private async refresh(): Promise<void> {
    if (!this.inflight) {
      this.inflight = (async () => {
        const { keys } = await this.fetchJwks(`https://${this.cfg.teamDomain}/cdn-cgi/access/certs`);
        const next = new Map<string, Jwk>();
        for (const k of keys ?? []) if (k.kid && k.kty === "RSA") next.set(k.kid, k);
        this.keys = next;
        this.fetchedAt = this.now();
      })().finally(() => { this.inflight = null; });
    }
    return this.inflight;
  }

  private async keyFor(kid: string): Promise<Jwk | null> {
    const stale = this.now() - this.fetchedAt > JWKS_TTL_MS;
    if (stale || !this.keys.has(kid)) {
      // An unknown kid is a key rotation as often as a forgery: fetch once more,
      // at most once a minute for unknown kids, always when stale.
      if (stale || this.now() - this.fetchedAt > 60_000) {
        try { await this.refresh(); } catch { /* keep what we had */ }
      }
    }
    return this.keys.get(kid) ?? null;
  }

  /** null when the token is good; otherwise why it is not. */
  async check(token: string | undefined): Promise<string | null> {
    if (!token) return "no Cloudflare Access token";
    const parts = token.split(".");
    if (parts.length !== 3) return "malformed Access token";
    const header = b64urlJson(parts[0]);
    const payload = b64urlJson(parts[1]);
    if (!header || !payload) return "malformed Access token";
    if (header.alg !== "RS256" || typeof header.kid !== "string") return "Access token algorithm not accepted";
    const jwk = await this.keyFor(header.kid);
    if (!jwk) return "Access token signed by an unknown key";
    let ok = false;
    try {
      ok = verifySignature("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(parts[2], "base64url"));
    } catch {
      ok = false;
    }
    if (!ok) return "Access token signature does not verify";
    const aud = payload.aud;
    const auds = Array.isArray(aud) ? aud : [aud];
    if (!auds.includes(this.cfg.aud)) return "Access token is for another application";
    if (payload.iss !== `https://${this.cfg.teamDomain}`) return "Access token from another team";
    const nowS = Math.floor(this.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp + CLOCK_SKEW_S < nowS) return "Access token expired";
    if (typeof payload.nbf === "number" && payload.nbf - CLOCK_SKEW_S > nowS) return "Access token not valid yet";
    return null;
  }
}

// --- Private addresses -------------------------------------------------------

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((n, o) => (n * 256) + Number(o), 0) >>> 0;
}

const V4_BLOCKS: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 3], // multicast, reserved and broadcast: 224.0.0.0 to 255.255.255.255
];

/** True for an address a public viewer may not reach: loopback, private, link-local, reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const n = v4ToInt(ip);
    return V4_BLOCKS.some(([base, bits]) => ((n ^ v4ToInt(base)) >>> (32 - bits)) === 0);
  }
  if (v !== 6) return true; // not an address at all: refuse
  const words = expandV6(ip.toLowerCase().split("%")[0]);
  if (!words) return true;
  const tail4 = `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
  if (words.slice(0, 7).every((w) => w === 0) && words[7] <= 1) return true;        // :: and ::1
  if (words.slice(0, 6).every((w) => w === 0)) return isPrivateAddress(tail4);       // ::a.b.c.d (IPv4-compatible)
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) return isPrivateAddress(tail4); // ::ffff:a.b.c.d
  if (words[0] === 0x64 && words[1] === 0xff9b) return isPrivateAddress(tail4);      // NAT64 of an IPv4 address
  const w0 = words[0];
  return (w0 & 0xfe00) === 0xfc00   // fc00::/7 unique local
    || (w0 & 0xffc0) === 0xfe80     // fe80::/10 link-local
    || (w0 & 0xffc0) === 0xfec0     // fec0::/10 site-local (deprecated)
    || (w0 & 0xff00) === 0xff00     // ff00::/8 multicast
    || (w0 === 0x2001 && words[1] === 0x0db8); // documentation
}

function expandV6(a: string): number[] | null {
  let s = a;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = v4ToInt(v4[1]);
    s = s.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const all = [...head, ...Array(fill).fill("0"), ...tail];
  if (all.length !== 8) return null;
  const out = all.map((h) => parseInt(h, 16));
  return out.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? out : null;
}

export type Resolver = (host: string) => Promise<string[]>;
const defaultResolver: Resolver = async (host) => (await lookup(host, { all: true, verbatim: true })).map((r) => r.address);

const HOST_CACHE_MS = 60_000;

/**
 * Is this host one a public viewer may not reach? Loopback names, IP literals
 * in a private range, and names that resolve to any private address. A name
 * that does not resolve counts as private: refuse what we cannot place.
 */
export class PrivateHostCheck {
  private cache = new Map<string, { at: number; priv: boolean }>();
  /**
   * `allowed` is the egress gate's own rule by default (egress.ts), which also
   * refuses this machine's own public addresses: from here, 192.0.2.1:8443
   * is a service behind the firewall, not a website.
   */
  constructor(
    private resolve: Resolver = defaultResolver,
    private now: () => number = Date.now,
    private allowed: (ip: string) => boolean = (ip) => allowedEgressAddress(ip),
  ) {}

  private blocked(ip: string): boolean {
    return isPrivateAddress(ip) || !this.allowed(ip);
  }

  async isPrivate(hostname: string): Promise<boolean> {
    const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (h === "" || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
    if (isIP(h)) return this.blocked(h);
    const hit = this.cache.get(h);
    if (hit && this.now() - hit.at < HOST_CACHE_MS) return hit.priv;
    let priv = true;
    try {
      const addrs = await this.resolve(h);
      priv = addrs.length === 0 || addrs.some((a) => this.blocked(a));
    } catch {
      priv = true;
    }
    this.cache.set(h, { at: this.now(), priv });
    if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value as string);
    return priv;
  }
}
