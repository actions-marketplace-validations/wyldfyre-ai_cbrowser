/**
 * Live view: watch the daemon's browser from your own browser and drive it
 * with the mouse and keyboard (`cbrowser view`).
 *
 * The daemon serves a page at /view. The page streams frames from
 * /view/stream and sends input to /view/input, both authorized by a view key
 * the page reads from its own URL fragment. The fragment never reaches a
 * server or an access log, and the CLI opens the URL through a 0600 launcher
 * file, so the key is never in a process argument list either.
 *
 * The view key is not the daemon token. It reaches only these /view paths:
 * frames, input on the page, navigation of the page, and the overlay layers.
 * It cannot reach /command, so it cannot evaluate script or write files.
 *
 * Transport: one streamed HTTP response of newline-delimited JSON for frames,
 * one POST per input batch. Node has no WebSocket server without a package,
 * and a streamed fetch also works inside an MCP App widget, where this channel
 * is meant to go next.
 *
 * Frames: CDP Page.startScreencast on Chromium. A frame is acknowledged only
 * after its write has flushed, so a slow viewer slows the stream instead of
 * filling memory. Firefox and WebKit have no screencast and get a screenshot
 * loop.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Page, CDPSession } from "playwright";
import { VIEW_HTML, VIEW_JS, VIEW_CSS } from "./assets.js";
import { computeHeatmapLayer, computeTargetsLayer } from "./layers.js";
import { AccessVerifier, PrivateHostCheck, isRemoteRequest, type PublicViewConfig } from "./public-access.js";

export const VIEW_KEY_HEADER = "x-cbrowser-view-key";
/** Keys alive at once. Each `cbrowser view` mints one; older ones stay valid until `view --stop`. */
const MAX_KEYS = 8;
/** A view link lasts 12 hours, or until `view --stop` or the daemon stops. */
const KEY_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_INPUT_BODY = 64 * 1024;
const MAX_EVENTS = 200;
const MAX_TEXT = 1000;
/** Screenshot-loop interval for engines without a screencast (ms). */
const POLL_MS = 250;
/** How often an open viewer counts as daemon activity (ms). */
const KEEPALIVE_MS = 1_000;

export interface LiveViewHost {
  getPage(): Promise<Page>;
  /** The daemon's own navigate, so the viewer goes through the same checks as `cbrowser navigate`. */
  navigate(url: string): Promise<{ success?: boolean; error?: string; message?: string }>;
  engine(): "chromium" | "firefox" | "webkit";
  /** Called on input and while a viewer is open, so the daemon does not idle out under it. */
  activity(): void;
}

type Point = { x: number; y: number };
export type ViewEvent =
  | ({ k: "move" } & Point)
  | ({ k: "down" | "up"; b: "left" | "right" | "middle" } & Point)
  | ({ k: "wheel"; dx: number; dy: number } & Point)
  | { k: "key"; a: "down" | "up"; key: string }
  | { k: "text"; s: string }
  | { k: "nav"; url: string }
  | { k: "back" }
  | { k: "reload" };

const HOST_OK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
const BUTTONS = new Set(["left", "right", "middle"]);
const COORD_MAX = 20_000;

function finite(n: unknown, max = COORD_MAX): n is number {
  return typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= max;
}

/** Parse and bound one input event; null when it is not a well-formed event. */
export function parseViewEvent(raw: unknown): ViewEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  switch (e.k) {
    case "move":
      return finite(e.x) && finite(e.y) ? { k: "move", x: e.x, y: e.y } : null;
    case "down":
    case "up":
      return finite(e.x) && finite(e.y) && typeof e.b === "string" && BUTTONS.has(e.b)
        ? { k: e.k, x: e.x, y: e.y, b: e.b as "left" | "right" | "middle" } : null;
    case "wheel":
      return finite(e.x) && finite(e.y) && finite(e.dx, 10_000) && finite(e.dy, 10_000)
        ? { k: "wheel", x: e.x, y: e.y, dx: e.dx, dy: e.dy } : null;
    case "key":
      return (e.a === "down" || e.a === "up") && typeof e.key === "string" && e.key.length > 0 && e.key.length <= 32
        ? { k: "key", a: e.a, key: e.key } : null;
    case "text":
      return typeof e.s === "string" && e.s.length > 0 && e.s.length <= MAX_TEXT ? { k: "text", s: e.s } : null;
    case "nav":
      return typeof e.url === "string" && e.url.length > 0 && e.url.length <= 4096 ? { k: "nav", url: e.url } : null;
    case "back":
      return { k: "back" };
    case "reload":
      return { k: "reload" };
    default:
      return null;
  }
}

/**
 * A typed address without a scheme gets https://, as an address bar does.
 * Anything but http and https is refused (null): the view key grants the page,
 * not the files of the machine the daemon runs on, and file:, view-source:,
 * javascript:, data: and chrome: would hand over exactly that.
 */
export function normalizeAddress(input: string): string | null {
  const s = input.trim();
  // host:port with no scheme ("localhost:3000") is an address, not a scheme.
  const withScheme = /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s) ? s : "https://" + s;
  let u: URL;
  try { u = new URL(withScheme); } catch { return null; }
  return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
}

/** Pages the viewer shows and drives. Everything else is the machine's, not the page's. */
export function viewable(url: string): boolean {
  if (url === "about:blank") return true;
  try {
    const p = new URL(url).protocol;
    return p === "http:" || p === "https:";
  } catch {
    return false;
  }
}

const REVOKED = "this view link is not valid any more; run cbrowser view again";
/** Open viewers at once; each one holds its own screencast. */
const MAX_STREAMS = 6;

interface Stream { res: ServerResponse; close(reason: string): void }

export class LiveView {
  private keys = new Map<string, number>();
  private streams = new Set<Stream>();
  /** Input runs one event at a time, in arrival order, across requests. */
  private queue: Promise<unknown> = Promise.resolve();
  private heatmapBusy = false;

  private publicCfg: PublicViewConfig | null;
  private verifier: AccessVerifier | null;
  private privateHosts: PrivateHostCheck;

  /**
   * `opts.public` turns on the public view (src/view/public-access.ts): a
   * request through the tunnel needs a Cloudflare Access token, reaches only
   * /view, and never sees or drives a page on a private address.
   */
  constructor(private host: LiveViewHost, opts: { public?: PublicViewConfig | null; verifier?: AccessVerifier; privateHosts?: PrivateHostCheck } = {}) {
    this.publicCfg = opts.public ?? null;
    this.verifier = this.publicCfg ? (opts.verifier ?? new AccessVerifier(this.publicCfg)) : null;
    this.privateHosts = opts.privateHosts ?? new PrivateHostCheck();
  }

  /** The public view's address, when there is one. */
  publicUrl(): string | null {
    return this.publicCfg ? `https://${this.publicCfg.host}/view` : null;
  }

  /**
   * May this viewer see and drive the page at `url`? Loopback viewers: any
   * http(s) page. Remote viewers: not a page on this machine or a private
   * network, which the browser can reach and the internet must not.
   */
  private async shows(url: string, remote: boolean): Promise<boolean> {
    if (!viewable(url)) return false;
    if (!remote || url === "about:blank") return true;
    try {
      return !(await this.privateHosts.isPrivate(new URL(url).hostname));
    } catch {
      return false;
    }
  }

  /** Mint a view key. The oldest is dropped past MAX_KEYS. */
  mint(): string {
    const key = randomBytes(24).toString("base64url");
    this.keys.set(key, Date.now());
    while (this.keys.size > MAX_KEYS) this.keys.delete(this.keys.keys().next().value as string);
    return key;
  }

  /** Revoke every key and end every open stream. */
  stop(): { revoked: number; streams: number } {
    const revoked = this.keys.size;
    const streams = this.streams.size;
    this.keys.clear();
    for (const s of [...this.streams]) s.close("stopped");
    return { revoked, streams };
  }

  status(): { keys: number; viewers: number } {
    return { keys: this.keys.size, viewers: this.streams.size };
  }

  /** The key this request carries, when it is a live one; null otherwise. */
  private keyOk(req: IncomingMessage): string | null {
    const got = req.headers[VIEW_KEY_HEADER];
    if (typeof got !== "string") return null;
    const g = Buffer.from(got);
    for (const k of this.keys.keys()) {
      const b = Buffer.from(k);
      if (b.length === g.length && timingSafeEqual(b, g)) return this.valid(k) ? k : null;
    }
    return null;
  }

  /**
   * Still minted and not expired. Checked again after every await that a
   * request or stream passes through, so `view --stop` and expiry also stop
   * work admitted before them (cross-vendor audit, 2026-12-23).
   */
  private valid(key: string): boolean {
    const minted = this.keys.get(key);
    if (minted === undefined) return false;
    if (Date.now() - minted > KEY_TTL_MS) { this.keys.delete(key); return false; }
    return true;
  }

  /** Handle a /view request. Returns false when the path is not ours. */
  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const path = (req.url ?? "").split("?")[0];
    const remote = isRemoteRequest(req, this.publicCfg);
    const isView = path === "/view" || path.startsWith("/view/");
    // Through the tunnel, only /view exists: /command and /shutdown are this
    // machine's, whatever token a request might carry.
    if (remote && !isView) { send(res, 404, { error: "not found" }); return true; }
    if (!isView) return false;

    if (remote) {
      // Cloudflare's proxy headers on a daemon with no public view mean a
      // tunnel points here that nobody configured for it: refuse.
      if (!this.publicCfg || !this.verifier) { send(res, 403, { error: "this daemon has no public view" }); return true; }
      const why = await this.verifier.check(header(req, "cf-access-jwt-assertion"));
      if (why) { send(res, 403, { error: why }); return true; }
    } else if (!HOST_OK.test(req.headers.host ?? "")) {
      // DNS rebinding: a page on another name that resolves to 127.0.0.1 reaches
      // this port with its own Host. Only the loopback names (and the public
      // name, through Access, above) are ours.
      send(res, 403, { error: "forbidden host" });
      return true;
    }
    // No CORS headers on any /view path: a cross-origin page cannot send the
    // key header (its preflight gets no Allow-Origin), and same-origin needs none.
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return true; }

    if (req.method === "GET" && path === "/view") return asset(res, VIEW_HTML, "text/html; charset=utf-8");
    if (req.method === "GET" && path === "/view/app.js") return asset(res, VIEW_JS, "text/javascript; charset=utf-8");
    if (req.method === "GET" && path === "/view/app.css") return asset(res, VIEW_CSS, "text/css; charset=utf-8");

    const key = this.keyOk(req);
    if (!key) {
      send(res, 401, { error: REVOKED });
      return true;
    }
    this.host.activity();

    if (req.method === "GET" && path === "/view/stream") { await this.stream(key, res, remote); return true; }
    if (req.method === "POST" && path === "/view/input") { await this.input(key, req, res, remote); return true; }
    if (req.method === "POST" && path === "/view/layer") { await this.layer(req, res, remote); return true; }
    if (req.method === "GET" && path === "/view/personas") {
      const { listPersonas } = await import("../personas.js");
      send(res, 200, { personas: listPersonas() });
      return true;
    }
    send(res, 404, { error: "not found" });
    return true;
  }

  private async stream(key: string, res: ServerResponse, remote: boolean): Promise<void> {
    // Each viewer holds its own screencast; a handful is plenty on one machine.
    if (this.streams.size >= MAX_STREAMS) return send(res, 429, { error: `at most ${MAX_STREAMS} viewers at once` });
    const page = await this.host.getPage();
    if (!this.valid(key)) return send(res, 401, { error: REVOKED });
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    let open = true;
    let cdp: CDPSession | null = null;
    let poll: NodeJS.Timeout | null = null;
    // Activity for the daemon, and the moment an expired or revoked key's
    // stream ends (a key is otherwise checked only when a request arrives).
    const keepalive = setInterval(() => {
      if (!this.valid(key)) { stream.close("stopped"); return; }
      this.host.activity();
    }, KEEPALIVE_MS);
    const write = (msg: unknown): Promise<void> => new Promise((resolve) => {
      if (!open) return resolve();
      res.write(JSON.stringify(msg) + "\n", () => resolve());
    });
    const sendMeta = async () => {
      if (!open) return;
      // A page the viewer may not show does not name itself either: a file:
      // URL or title is the very thing the scheme rule keeps private.
      if (!(await this.shows(page.url(), remote))) { await write({ t: "meta", url: "", title: "" }); return; }
      let title = "";
      try { title = await page.title(); } catch { /* navigating */ }
      await write({ t: "meta", url: page.url(), title });
    };
    // Frames only of http, https and about:blank. The agent (or history) can
    // put a file:, data:, view-source: or browser page in front of the viewer;
    // it gets one "blocked" notice instead, and no pixels.
    let blockedSent = false;
    const sendFrame = async (d: string, w: number, h: number) => {
      if (!(await this.shows(page.url(), remote))) {
        if (!blockedSent) { blockedSent = true; await write({ t: "blocked" }); }
        return;
      }
      blockedSent = false;
      await write({ t: "frame", d, w, h });
    };
    const onNav = (frame: { parentFrame(): unknown }) => { if (!frame.parentFrame()) void sendMeta(); };
    const onClose = () => stream.close("page closed");

    const stream: Stream = {
      res,
      close: (reason: string) => {
        if (!open) return;
        void write({ t: "end", reason }).then(() => { open = false; res.end(); });
        cleanup();
      },
    };
    const cleanup = () => {
      clearInterval(keepalive);
      if (poll) clearTimeout(poll);
      page.off("framenavigated", onNav);
      page.off("close", onClose);
      this.streams.delete(stream);
      if (cdp) {
        const c = cdp;
        cdp = null;
        void c.send("Page.stopScreencast").catch(() => {}).finally(() => c.detach().catch(() => {}));
      }
    };
    this.streams.add(stream);
    res.on("close", () => { open = false; cleanup(); });
    page.on("framenavigated", onNav);
    page.on("close", onClose);
    await sendMeta();

    // A first frame at once: a screencast sends nothing until the page paints,
    // so a still page would otherwise show an empty viewer.
    const size = await viewportOf(page);
    try {
      if (await this.shows(page.url(), remote)) {
        const shot = await page.screenshot({ type: "jpeg", quality: 70 });
        await sendFrame(shot.toString("base64"), size.w, size.h);
      } else {
        await sendFrame("", size.w, size.h);
      }
    } catch { /* the screencast or the loop below will send one */ }

    if (this.host.engine() === "chromium") {
      cdp = await page.context().newCDPSession(page);
      cdp.on("Page.screencastFrame", (ev: { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) => {
        const c = cdp;
        void sendFrame(ev.data, ev.metadata?.deviceWidth ?? size.w, ev.metadata?.deviceHeight ?? size.h)
          .then(() => c?.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {}));
      });
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: 70, everyNthFrame: 1 });
    } else {
      const tick = async () => {
        if (!open) return;
        try {
          const s = await viewportOf(page);
          if (await this.shows(page.url(), remote)) {
            const shot = await page.screenshot({ type: "jpeg", quality: 60 });
            await sendFrame(shot.toString("base64"), s.w, s.h);
          } else {
            await sendFrame("", s.w, s.h);
          }
        } catch { /* page navigating; try again */ }
        if (open) poll = setTimeout(() => void tick(), POLL_MS);
      };
      poll = setTimeout(() => void tick(), POLL_MS);
    }
  }

  private async input(key: string, req: IncomingMessage, res: ServerResponse, remote: boolean): Promise<void> {
    const body = await readBody(req, MAX_INPUT_BODY);
    if (body === null) return send(res, 413, { error: "input batch too large" });
    let parsed: unknown;
    try { parsed = JSON.parse(body); } catch { return send(res, 400, { error: "not JSON" }); }
    const list = (parsed as { events?: unknown })?.events;
    if (!Array.isArray(list) || list.length > MAX_EVENTS) return send(res, 400, { error: `events must be an array of at most ${MAX_EVENTS}` });
    const events = list.map(parseViewEvent);
    if (events.some((e) => e === null)) return send(res, 400, { error: "malformed event" });

    // The key is checked again when the batch's turn comes: a batch queued
    // before `view --stop` must not run after it.
    const run = this.queue.then(() => (this.valid(key) ? this.apply(events as ViewEvent[], remote) : null));
    this.queue = run.catch(() => {});
    const result = await run;
    if (result === null) return send(res, 401, { error: REVOKED });
    send(res, 200, result);
  }

  private async apply(events: ViewEvent[], remote: boolean): Promise<{ applied: number; errors: string[]; navigation?: unknown }> {
    const page = await this.host.getPage();
    const errors: string[] = [];
    let applied = 0;
    let navigation: unknown;
    for (const e of events) {
      // On a page the viewer may not show, only typing a new address works.
      if (e.k !== "nav" && !(await this.shows(page.url(), remote))) {
        errors.push(`${e.k}: this page can't be used from the viewer; type a public http or https address to leave it`);
        continue;
      }
      try {
        switch (e.k) {
          case "move": await page.mouse.move(e.x, e.y); break;
          case "down": await page.mouse.move(e.x, e.y); await page.mouse.down({ button: e.b }); break;
          case "up": await page.mouse.move(e.x, e.y); await page.mouse.up({ button: e.b }); break;
          case "wheel": await page.mouse.move(e.x, e.y); await page.mouse.wheel(e.dx, e.dy); break;
          case "key": await (e.a === "down" ? page.keyboard.down(e.key) : page.keyboard.up(e.key)); break;
          case "text": await page.keyboard.type(e.s); break;
          case "nav": {
            const target = normalizeAddress(e.url);
            if (!target) { errors.push("only http and https addresses can be opened from the viewer"); continue; }
            if (remote && !(await this.shows(target, true))) {
              errors.push("a public view can't open pages on this machine or a private network");
              continue;
            }
            const r = await this.host.navigate(target);
            navigation = r;
            if (r.success === false) errors.push(r.error ?? r.message ?? "navigation did not land on that page");
            break;
          }
          case "back": await page.goBack({ timeout: 15_000 }).catch(() => null); break;
          case "reload": await page.reload({ timeout: 30_000 }); break;
        }
        applied++;
      } catch (err) {
        // An unknown key name or a detached page fails that event, not the batch.
        errors.push(`${e.k}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
      }
    }
    return { applied, errors, ...(navigation !== undefined ? { navigation } : {}) };
  }

  private async layer(req: IncomingMessage, res: ServerResponse, remote: boolean): Promise<void> {
    const body = await readBody(req, 4096);
    let parsed: { name?: unknown; persona?: unknown } = {};
    try { parsed = JSON.parse(body ?? "{}"); } catch { return send(res, 400, { error: "not JSON" }); }
    const page = await this.host.getPage();
    // A file: listing's link labels are file names: no layers off http(s).
    if (!(await this.shows(page.url(), remote))) return send(res, 409, { error: "no layers on a page the viewer can't show" });
    if (parsed.name === "targets") return send(res, 200, await computeTargetsLayer(page));
    if (parsed.name === "heatmap") {
      const persona = typeof parsed.persona === "string" && parsed.persona.length <= 80 ? parsed.persona : "first-timer";
      // One at a time: the map is CPU work, and a viewer asks again after every settle.
      if (this.heatmapBusy) return send(res, 429, { error: "a heatmap is already being computed" });
      this.heatmapBusy = true;
      try {
        return send(res, 200, await computeHeatmapLayer(page, persona));
      } catch (err) {
        return send(res, 500, { error: `heatmap failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}` });
      } finally {
        this.heatmapBusy = false;
      }
    }
    send(res, 400, { error: "unknown layer; known: heatmap, targets" });
  }
}

async function viewportOf(page: Page): Promise<{ w: number; h: number }> {
  const v = page.viewportSize();
  if (v) return { w: v.width, h: v.height };
  try {
    const [w, h] = await page.evaluate(() => [window.innerWidth, window.innerHeight]);
    return { w, h };
  } catch {
    return { w: 1280, h: 800 };
  }
}

function readBody(req: IncomingMessage, max: number): Promise<string | null> {
  return new Promise((resolve) => {
    let body = "";
    let over = false;
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      body += chunk.toString("utf8");
      if (body.length > max) { over = true; resolve(null); req.resume(); }
    });
    req.on("end", () => { if (!over) resolve(body); });
    req.on("error", () => resolve(null));
  });
}

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function asset(res: ServerResponse, body: string, type: string): true {
  res.writeHead(200, { "Content-Type": type, ...SECURITY_HEADERS });
  res.end(body);
  return true;
}

function send(res: ServerResponse, status: number, data: unknown): void {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(data));
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === "string" ? v : undefined;
}
