/**
 * `cbrowser view`: the live view of the daemon's browser (src/view/).
 *
 * The real path: `cbrowser view --no-open <url>` starts a detached daemon and
 * prints a link; this test then talks to the daemon's /view endpoints the way
 * the viewer page does. A fixture page reports its own clicks, typing and
 * scrolling back to the fixture server, so every input claim is checked on the
 * page itself, not on what the daemon says it did.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { chromium, firefox } from "playwright";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const CLI = resolve(import.meta.dir, "..", "src", "cli.ts");
const TIMEOUT = 90_000;

const FIXTURE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>View fixture</title>
<style>body{margin:0;font:16px sans-serif}h1{margin:0}.tall{height:3000px;position:relative}
#b{position:absolute;left:100px;top:100px;width:160px;height:60px}
#t{position:absolute;left:100px;top:220px;width:300px;height:40px}
.tiny{position:absolute;left:400px;top:100px;width:10px;height:10px;display:block}</style></head>
<body><div class="tall"><h1>Live view fixture</h1><button id="b">Count</button>
<input id="t" aria-label="Text"><a class="tiny" href="#x">x</a></div>
<script>
const beacon=(k,v)=>fetch('/hit?k='+k+'&v='+encodeURIComponent(v));
let n=0;document.getElementById('b').addEventListener('click',()=>beacon('click',++n));
document.getElementById('t').addEventListener('input',e=>beacon('text',e.target.value));
let st;addEventListener('scroll',()=>{clearTimeout(st);st=setTimeout(()=>beacon('scroll',scrollY),100)});
</script></body></html>`;

const hits: Array<{ k: string; v: string }> = [];
let fixture: ReturnType<typeof Bun.serve>;
let base = "";
let dataDir = "";
let idleDir = "";
let port = 0;
let link = "";
let key = "";
let viewBase = "";
let runSeq = 0;
let stdout = "";

async function freePort(): Promise<number> {
  return await new Promise((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

/** The CLI through bash with output in files: a detached daemon keeps pipes open. */
async function cli(dir: string, ...rest: Array<string | Record<string, string>>): Promise<{ code: number; stdout: string; stderr: string }> {
  // An optional env object right after `dir` overrides the defaults below.
  const extraEnv = typeof rest[0] === "object" ? rest.shift() as Record<string, string> : {};
  const args = rest as string[];
  const n = runSeq++;
  const out = join(dir, `out-${n}.txt`);
  const err = join(dir, `err-${n}.txt`);
  const codePath = join(dir, `code-${n}.txt`);
  const proc = Bun.spawn(
    ["bash", "-c", 'bun run "$0" "$@" > "$CB_OUT" 2> "$CB_ERR"; c=$?; echo $c > "$CB_CODE"; exit $c', CLI, ...args],
    { env: { ...process.env, CBROWSER_DATA_DIR: dir, CB_OUT: out, CB_ERR: err, CB_CODE: codePath, DISPLAY: "", WAYLAND_DISPLAY: "", ...extraEnv }, stdout: "ignore", stderr: "ignore" },
  );
  const fromFile = (async () => {
    for (let i = 0; i < 2400; i++) {
      if (existsSync(codePath)) {
        const raw = readFileSync(codePath, "utf8").trim();
        if (raw) return Number(raw);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`cli never reported an exit code: ${args.join(" ")}`);
  })();
  const code = await Promise.race([proc.exited, fromFile]);
  return { code, stdout: existsSync(out) ? readFileSync(out, "utf8") : "", stderr: existsSync(err) ? readFileSync(err, "utf8") : "" };
}

async function waitFor<T>(fn: () => T | undefined | null | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}

type Msg = { t: string; d?: string; w?: number; h?: number; url?: string; reason?: string };
function openStream(at: string, k: string): { msgs: Msg[]; status: Promise<number>; done: Promise<void>; close(): void } {
  const msgs: Msg[] = [];
  const ctrl = new AbortController();
  let setStatus: (n: number) => void = () => {};
  const status = new Promise<number>((r) => { setStatus = r; });
  const done = (async () => {
    try {
      const res = await fetch(`${at}/view/stream`, { headers: { "x-cbrowser-view-key": k }, signal: ctrl.signal });
      setStatus(res.status);
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const r = await reader.read();
        if (r.done) return;
        buf += dec.decode(r.value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line) msgs.push(JSON.parse(line));
        }
      }
    } catch { setStatus(0); }
  })();
  return { msgs, status, done, close: () => ctrl.abort() };
}

async function input(events: unknown[], k = key): Promise<{ status: number; body: { applied?: number; errors?: string[]; navigation?: { success?: boolean } } }> {
  const res = await fetch(`${viewBase}/view/input`, {
    method: "POST",
    headers: { "x-cbrowser-view-key": k, "Content-Type": "application/json" },
    body: JSON.stringify({ events }),
  });
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  fixture = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/hit") {
        hits.push({ k: u.searchParams.get("k") ?? "", v: u.searchParams.get("v") ?? "" });
        return new Response("ok");
      }
      const html = u.pathname === "/second" ? FIXTURE.replace("View fixture", "Second page") : FIXTURE;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  base = `http://127.0.0.1:${fixture.port}`;
  dataDir = mkdtempSync(join(tmpdir(), "cb-live-view-"));
  idleDir = mkdtempSync(join(tmpdir(), "cb-live-view-idle-"));
  port = await freePort();
  const r = await cli(dataDir, "view", "--no-open", "--port", String(port), `${base}/`);
  stdout = r.stdout;
  if (r.code !== 0) throw new Error(`cbrowser view failed: ${r.stderr}\n${r.stdout}`);
  link = (/http:\/\/127\.0\.0\.1:\d+\/view#k=[A-Za-z0-9_-]+/.exec(r.stdout) ?? [""])[0];
  key = link.split("#k=")[1] ?? "";
  viewBase = link.split("/view#")[0];
}, TIMEOUT);

afterAll(async () => {
  await cli(dataDir, "daemon", "stop").catch(() => {});
  await cli(idleDir, "daemon", "stop").catch(() => {});
  fixture?.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(idleDir, { recursive: true, force: true });
}, TIMEOUT);

describe("cbrowser view", () => {
  test("prints a loopback link with the key in the fragment, and the launcher is 0600", () => {
    expect(link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port}/view#k=`));
    expect(key.length).toBeGreaterThanOrEqual(32);
    expect(stdout).toContain("Anyone with this link can drive the browser");
    const launcher = join(dataDir, "view-open.html");
    expect(statSync(launcher).mode & 0o777).toBe(0o600);
    expect(readFileSync(launcher, "utf8")).toContain(`#k=${key}`);
  });

  test("the page, script and style are served with a self-only CSP and no inline script", async () => {
    for (const [path, type] of [["/view", "text/html"], ["/view/app.js", "text/javascript"], ["/view/app.css", "text/css"]]) {
      const res = await fetch(`${viewBase}${path}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(type);
      expect(res.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
      if (path === "/view") {
        const html = await res.text();
        expect(html).toContain('<script src="/view/app.js" defer></script>');
        expect(html).not.toMatch(/<script>(?!<)/);
        expect(html).not.toMatch(/\son[a-z]+=/i);
      }
    }
  });

  test("Anti: stream, input and layers refuse a missing or wrong key", async () => {
    expect((await fetch(`${viewBase}/view/stream`)).status).toBe(401);
    const wrong = openStream(viewBase, "x".repeat(key.length));
    expect(await wrong.status).toBe(401);
    expect((await input([{ k: "move", x: 1, y: 1 }], "nope")).status).toBe(401);
    expect((await fetch(`${viewBase}/view/layer`, { method: "POST", body: "{}" })).status).toBe(401);
  });

  test("Anti: the view key does not open /command or /shutdown", async () => {
    const body = JSON.stringify({ command: "getPage", args: {} });
    for (const headers of [{ "x-cbrowser-view-key": key }, { "X-CBrowser-Daemon-Token": key }] as Array<Record<string, string>>) {
      expect((await fetch(`${viewBase}/command`, { method: "POST", headers, body })).status).toBe(401);
      expect((await fetch(`${viewBase}/shutdown`, { method: "POST", headers })).status).toBe(401);
    }
  });

  test("Anti: another Host name (DNS rebinding) gets 403 on every /view path", async () => {
    const { request } = await import("node:http");
    for (const path of ["/view", "/view/app.js", "/view/stream", "/view/input"]) {
      const status = await new Promise<number>((r, j) => {
        const req = request({ host: "127.0.0.1", port, path, method: "GET", headers: { Host: "evil.example:80", "x-cbrowser-view-key": key } }, (res) => { res.resume(); r(res.statusCode ?? 0); });
        req.on("error", j);
        req.end();
      });
      expect(status).toBe(403);
    }
  });

  test("the stream delivers JPEG frames of the daemon's page and its URL, the first within 5 s", async () => {
    const t0 = Date.now();
    const s = openStream(viewBase, key);
    expect(await s.status).toBe(200);
    const frame = await waitFor(() => s.msgs.find((m) => m.t === "frame"), 10_000);
    expect(Date.now() - t0).toBeLessThan(5000);
    const bytes = Buffer.from(frame.d ?? "", "base64");
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(frame.w).toBeGreaterThan(0);
    const meta = s.msgs.find((m) => m.t === "meta");
    expect(meta?.url).toBe(`${base}/`);
    s.close();
  }, TIMEOUT);

  test("a click at the button's place clicks it on the page", async () => {
    const before = hits.filter((h) => h.k === "click").length;
    const r = await input([{ k: "move", x: 180, y: 130 }, { k: "down", x: 180, y: 130, b: "left" }, { k: "up", x: 180, y: 130, b: "left" }]);
    expect(r.status).toBe(200);
    expect(r.body.errors).toEqual([]);
    await waitFor(() => hits.filter((h) => h.k === "click").length > before);
  }, TIMEOUT);

  test("typed keys land as text in the focused field", async () => {
    await input([{ k: "down", x: 250, y: 240, b: "left" }, { k: "up", x: 250, y: 240, b: "left" }]);
    const r = await input([{ k: "text", s: "hel" }, { k: "text", s: "lo" }, { k: "key", a: "down", key: "Backspace" }, { k: "key", a: "up", key: "Backspace" }]);
    expect(r.body.errors).toEqual([]);
    await waitFor(() => hits.some((h) => h.k === "text" && h.v === "hell"));
  }, TIMEOUT);

  test("a wheel event scrolls the page", async () => {
    await input([{ k: "wheel", x: 300, y: 300, dx: 0, dy: 600 }]);
    const hit = await waitFor(() => hits.find((h) => h.k === "scroll" && Number(h.v) >= 500));
    expect(Number(hit.v)).toBeGreaterThanOrEqual(500);
  }, TIMEOUT);

  test("layers: targets flags the 10 px link, the heatmap is a grid with page structure", async () => {
    const post = (body: unknown) => fetch(`${viewBase}/view/layer`, { method: "POST", headers: { "x-cbrowser-view-key": key, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    await input([{ k: "wheel", x: 300, y: 300, dx: 0, dy: -5000 }]);
    type Targets = { boxes: Array<{ label: string; small: boolean }>; small: number };
    // The wheel returns before the page has finished scrolling back.
    let t: Targets = { boxes: [], small: 0 };
    for (let i = 0; i < 40 && !t.boxes.some((b) => b.label === "Count"); i++) {
      await new Promise((r) => setTimeout(r, 100));
      t = await (await post({ name: "targets" })).json() as Targets;
    }
    expect(t.boxes.find((b) => b.label === "Count")?.small).toBe(false);
    expect(t.boxes.find((b) => b.label === "x")?.small).toBe(true);
    const h = await (await post({ name: "heatmap", persona: "first-timer" })).json() as { rows: number; cols: number; cells: number[]; model: string };
    expect(h.rows * h.cols).toBe(h.cells.length);
    expect(Math.max(...h.cells)).toBe(1);
    expect(h.model).toBe("visual+semantic");
    expect((await post({ name: "nope" })).status).toBe(400);
  }, TIMEOUT);

  test("the address field navigates, and the stream reports the new URL", async () => {
    const s = openStream(viewBase, key);
    await waitFor(() => s.msgs.find((m) => m.t === "meta"));
    const r = await input([{ k: "nav", url: `${base}/second` }]);
    expect(r.body.navigation?.success).not.toBe(false);
    await waitFor(() => s.msgs.find((m) => m.t === "meta" && m.url === `${base}/second`));
    s.close();
  }, TIMEOUT);

  test("Anti: a malformed event is refused whole", async () => {
    expect((await input([{ k: "move", x: "1", y: 2 }])).status).toBe(400);
    expect((await input([{ k: "eval", s: "alert(1)" }])).status).toBe(400);
  });

  test("Anti: the address field opens only http and https", async () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "view-source:http://127.0.0.1/", "data:text/html,hi", "chrome://version"]) {
      const r = await input([{ k: "nav", url }]);
      expect(r.status).toBe(200);
      expect(r.body.errors?.[0]).toContain("only http and https");
      expect(r.body.navigation).toBeUndefined();
    }
  }, TIMEOUT);

  test("the agent and the viewer drive the same page at once", async () => {
    const s = openStream(viewBase, key);
    await waitFor(() => s.msgs.find((m) => m.t === "frame"));
    const before = hits.filter((h) => h.k === "click").length;
    const agent = await cli(dataDir, "click", "#b");
    expect(agent.code).toBe(0);
    await input([{ k: "down", x: 180, y: 130, b: "left" }, { k: "up", x: 180, y: 130, b: "left" }]);
    await waitFor(() => hits.filter((h) => h.k === "click").length >= before + 2);
    const framesNow = s.msgs.filter((m) => m.t === "frame").length;
    await input([{ k: "wheel", x: 300, y: 300, dx: 0, dy: 300 }]);
    await waitFor(() => s.msgs.filter((m) => m.t === "frame").length > framesNow);
    s.close();
  }, TIMEOUT);

  test("Anti: a file: page the agent opened gets no pixels, no URL, no input and no layers", async () => {
    const s = openStream(viewBase, key);
    await waitFor(() => s.msgs.find((m) => m.t === "frame"));
    const agent = await cli(dataDir, "navigate", "file:///etc/hostname");
    expect(agent.code).toBe(0);
    const blockedAt = await waitFor(() => { const i = s.msgs.findIndex((m) => m.t === "blocked"); return i >= 0 ? i + 1 : 0; });
    await new Promise((r) => setTimeout(r, 1000));
    const after = s.msgs.slice(blockedAt - 1);
    expect(after.some((m) => m.t === "frame")).toBe(false);
    expect(after.some((m) => m.t === "meta" && (m.url ?? "").startsWith("file:"))).toBe(false);
    const click = await input([{ k: "down", x: 10, y: 10, b: "left" }, { k: "back" }]);
    expect(click.body.applied).toBe(0);
    expect(click.body.errors?.[0]).toContain("can't be used from the viewer");
    const layer = await fetch(`${viewBase}/view/layer`, { method: "POST", headers: { "x-cbrowser-view-key": key, "Content-Type": "application/json" }, body: JSON.stringify({ name: "targets" }) });
    expect(layer.status).toBe(409);
    // Typing an http address still leaves the page, and frames come back.
    await input([{ k: "nav", url: `${base}/` }]);
    await waitFor(() => s.msgs.slice(blockedAt).some((m) => m.t === "frame"));
    s.close();
  }, TIMEOUT);

  test("through the viewer page itself: canvas clicks, fast typing in order, and the wheel reach the page", async () => {
    const s = openStream(viewBase, key);
    const frame = await waitFor(() => s.msgs.find((m) => m.t === "frame"));
    s.close();
    const viewW = frame.w ?? 1280;
    const viewH = frame.h ?? 800;
    const b = await chromium.launch();
    try {
      const viewer = await b.newPage({ viewport: { width: 1000, height: 900 } });
      await viewer.goto(link);
      await viewer.waitForFunction(() => document.getElementById("status")?.textContent === "Live", undefined, { timeout: 15_000 });
      await viewer.waitForTimeout(500);
      const rect = await viewer.evaluate(() => { const r = document.getElementById("screen")!.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
      // Page coordinates to viewer coordinates: the canvas is scaled to fit.
      const at = (x: number, y: number) => ({ x: rect.x + (x / viewW) * rect.w, y: rect.y + (y / viewH) * rect.h });
      const clicksBefore = hits.filter((h) => h.k === "click").length;
      const button = at(180, 130);
      await viewer.mouse.click(button.x, button.y);
      await waitFor(() => hits.filter((h) => h.k === "click").length > clicksBefore);
      const field = at(250, 240);
      await viewer.mouse.click(field.x, field.y);
      await viewer.waitForTimeout(300);
      await viewer.keyboard.type("abcdefghij", { delay: 0 });
      await viewer.keyboard.type("XyZ", { delay: 0 });
      await waitFor(() => hits.some((h) => h.k === "text" && h.v === "abcdefghijXyZ"), 10_000);
      const mid = at(300, 300);
      await viewer.mouse.move(mid.x, mid.y);
      await viewer.mouse.wheel(0, 400);
      await waitFor(() => hits.some((h) => h.k === "scroll" && Number(h.v) >= 300));
      expect(viewer.url()).toBe(`${viewBase}/view`);
    } finally {
      await b.close();
    }
  }, TIMEOUT);

  test("the opener gets the 0600 launcher file, never the link with the key", async () => {
    const bin = mkdtempSync(join(tmpdir(), "cb-view-opener-"));
    const argvFile = join(bin, "argv.txt");
    writeFileSync(join(bin, "xdg-open"), `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\n`, { mode: 0o755 });
    const r = await cli(dataDir, { PATH: `${bin}:${process.env.PATH}`, DISPLAY: ":0" }, "view", "--port", String(port));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Opening the live view");
    const newKey = (/#k=([A-Za-z0-9_-]+)/.exec(r.stdout) ?? [])[1] ?? "";
    expect(newKey.length).toBeGreaterThanOrEqual(32);
    const argv = await waitFor(() => existsSync(argvFile) && readFileSync(argvFile, "utf8"));
    expect(argv.trim()).toBe(`file://${join(dataDir, "view-open.html")}`);
    expect(argv).not.toContain(newKey);
    expect(argv).not.toContain("#k=");
    rmSync(bin, { recursive: true, force: true });
  }, TIMEOUT);

  test("view --stop ends open streams and revokes the key", async () => {
    const s = openStream(viewBase, key);
    await waitFor(() => s.msgs.find((m) => m.t === "frame" || m.t === "meta"));
    const r = await cli(dataDir, "view", "--stop");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("revoked");
    await waitFor(() => s.msgs.find((m) => m.t === "end" && m.reason === "stopped"));
    expect((await input([{ k: "move", x: 1, y: 1 }])).status).toBe(401);
    expect(existsSync(join(dataDir, "view-open.html"))).toBe(false);
  }, TIMEOUT);

  test.skipIf(!existsSync(firefox.executablePath()))("firefox has no screencast; the screenshot loop streams frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-live-view-ff-"));
    try {
      const p = await freePort();
      expect((await cli(dir, "daemon", "start", "--port", String(p), "--browser", "firefox")).code).toBe(0);
      const v = await cli(dir, "view", "--no-open", "--port", String(p), `${base}/`);
      expect(v.code).toBe(0);
      const k = (/#k=([A-Za-z0-9_-]+)/.exec(v.stdout) ?? [])[1] ?? "";
      const s = openStream(`http://127.0.0.1:${p}`, k);
      expect(await s.status).toBe(200);
      await waitFor(() => s.msgs.filter((m) => m.t === "frame").length >= 3, 20_000);
      const bytes = Buffer.from(s.msgs.find((m) => m.t === "frame")?.d ?? "", "base64");
      expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
      s.close();
    } finally {
      await cli(dir, "daemon", "stop").catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("Anti: a public view's browser can't load a page on this machine; the public link is printed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-live-view-public-"));
    const env = {
      CBROWSER_VIEW_PUBLIC_HOST: "view.example.test",
      CBROWSER_VIEW_ACCESS_TEAM: "team.example.test",
      CBROWSER_VIEW_ACCESS_AUD: "aud-test",
    };
    try {
      const p = await freePort();
      expect((await cli(dir, env, "daemon", "start", "--port", String(p))).code).toBe(0);
      const before = hits.length;
      const nav = await cli(dir, env, "navigate", `${base}/hit?k=gate&v=public`);
      // The egress gate refuses 127.0.0.1 before any socket opens: no hit, no page.
      expect(nav.code).not.toBe(0);
      expect(hits.slice(before).some((h) => h.k === "gate")).toBe(false);
      const v = await cli(dir, env, "view", "--no-open", "--port", String(p));
      expect(v.code).toBe(0);
      expect(v.stdout).toMatch(/https:\/\/view\.example\.test\/view#k=[A-Za-z0-9_-]+/);
      // The control: the same page through a daemon without a public view loads.
      const ctrl = await cli(dataDir, "navigate", `${base}/hit?k=gate&v=local`);
      expect(ctrl.code).toBe(0);
      expect(hits.some((h) => h.k === "gate" && h.v === "local")).toBe(true);
    } finally {
      await cli(dir, env, "daemon", "stop").catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("Anti: with CBROWSER_CHROMIUM_SANDBOX=1 Chromium runs sandboxed or not at all, never with --no-sandbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cb-live-view-sandbox-"));
    const env = { CBROWSER_CHROMIUM_SANDBOX: "1" };
    try {
      const p = await freePort();
      expect((await cli(dir, env, "daemon", "start", "--port", String(p))).code).toBe(0);
      const nav = await cli(dir, env, "navigate", `${base}/`);
      if (nav.code !== 0) {
        // A machine that can't give Chromium user namespaces refuses to launch: fail closed.
        expect(nav.stdout + nav.stderr).toMatch(/sandbox/i);
        return;
      }
      // Every process of this daemon's browser, found by its profile dir.
      const procs = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).map((pid) => {
        try { return { pid, cmd: readFileSync(`/proc/${pid}/cmdline`, "utf8"), ppid: readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1] }; } catch { return null; }
      }).filter((x): x is { pid: string; cmd: string; ppid: string } => x !== null);
      const root = procs.find((x) => x.cmd.includes(`--user-data-dir=${join(dir, "browser-state")}`) && !x.cmd.includes("--type="));
      expect(root).toBeDefined();
      const tree = new Set([root!.pid]);
      for (let grew = true; grew;) { grew = false; for (const x of procs) if (tree.has(x.ppid) && !tree.has(x.pid)) { tree.add(x.pid); grew = true; } }
      const mine = procs.filter((x) => tree.has(x.pid));
      expect(mine.some((x) => x.cmd.includes("--no-sandbox"))).toBe(false);
      const renderers = mine.filter((x) => x.cmd.includes("--type=renderer"));
      expect(renderers.length).toBeGreaterThan(0);
      // The namespace sandbox: each renderer in a user namespace of its own.
      const self = readlinkSync("/proc/self/ns/user");
      for (const r of renderers) expect(readlinkSync(`/proc/${r.pid}/ns/user`)).not.toBe(self);
    } finally {
      await cli(dir, env, "daemon", "stop").catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  }, TIMEOUT);

  test("an open viewer keeps the daemon from idling out; without one it stops", async () => {
    const p = await freePort();
    expect((await cli(idleDir, "daemon", "start", "--port", String(p), "--timeout", "3s")).code).toBe(0);
    const v = await cli(idleDir, "view", "--no-open", "--port", String(p));
    expect(v.code).toBe(0);
    const k = (/#k=([A-Za-z0-9_-]+)/.exec(v.stdout) ?? [])[1] ?? "";
    const at = `http://127.0.0.1:${p}`;
    const s = openStream(at, k);
    expect(await s.status).toBe(200);
    await new Promise((r) => setTimeout(r, 6000));
    expect((await fetch(`${at}/ping`)).status).toBe(200);
    s.close();
    // The control: with the viewer gone the 3 s timeout is real.
    const gone = await (async () => {
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 250));
        try { await fetch(`${at}/ping`); } catch { return true; }
      }
      return false;
    })();
    expect(gone).toBe(true);
  }, TIMEOUT);
});
