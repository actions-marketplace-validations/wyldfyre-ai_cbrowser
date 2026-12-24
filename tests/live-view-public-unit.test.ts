/**
 * Public live view (src/view/public-access.ts): Cloudflare Access tokens are
 * checked at the daemon, only /view answers through the tunnel, and a remote
 * viewer never opens, sees or drives a page on a private address.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { LiveView } from "../src/view/live-view.js";
import { AccessVerifier, PrivateHostCheck, isPrivateAddress, publicViewConfigFromEnv, type PublicViewConfig } from "../src/view/public-access.js";

const CFG: PublicViewConfig = { host: "view.example.test", teamDomain: "team.example.test", aud: "aud-123" };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", kty: "RSA" };
const jwks = async () => ({ keys: [jwk] });

function token(payload: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1" }, key = privateKey): string {
  const h = Buffer.from(JSON.stringify(header)).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const s = sign("RSA-SHA256", Buffer.from(`${h}.${p}`), key).toString("base64url");
  return `${h}.${p}.${s}`;
}
const now = () => Math.floor(Date.now() / 1000);
const good = () => token({ aud: [CFG.aud], iss: `https://${CFG.teamDomain}`, exp: now() + 600, email: "x@example.test" });

describe("public view config", () => {
  test("none without a public host; refused without Access settings; read when complete", () => {
    expect(publicViewConfigFromEnv({})).toBeNull();
    expect(() => publicViewConfigFromEnv({ CBROWSER_VIEW_PUBLIC_HOST: "view.example.test" })).toThrow(/Cloudflare Access/);
    expect(() => publicViewConfigFromEnv({ CBROWSER_VIEW_PUBLIC_HOST: "view.example.test", CBROWSER_VIEW_ACCESS_TEAM: "t.example.test" })).toThrow(/Cloudflare Access/);
    expect(publicViewConfigFromEnv({ CBROWSER_VIEW_PUBLIC_HOST: "View.Example.Test", CBROWSER_VIEW_ACCESS_TEAM: "https://t.example.test/", CBROWSER_VIEW_ACCESS_AUD: "a" }))
      .toEqual({ host: "view.example.test", teamDomain: "t.example.test", aud: "a" });
  });
});

describe("Cloudflare Access token", () => {
  const v = new AccessVerifier(CFG, jwks);
  test("a token signed by the team key for this app passes", async () => {
    expect(await v.check(good())).toBeNull();
  });
  test("missing, wrong app, wrong team, expired, tampered, unsigned and foreign-key tokens fail", async () => {
    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
    const base = { aud: [CFG.aud], iss: `https://${CFG.teamDomain}`, exp: now() + 600 };
    const tampered = good().split(".");
    tampered[1] = Buffer.from(JSON.stringify({ ...base, aud: ["aud-123"], email: "evil@example.test" })).toString("base64url");
    const cases: Array<[string | undefined, RegExp]> = [
      [undefined, /no Cloudflare Access token/],
      ["a.b", /malformed/],
      [token({ ...base, aud: ["another"] }), /another application/],
      [token({ ...base, iss: "https://evil.example.test" }), /another team/],
      [token({ ...base, exp: now() - 3600 }), /expired/],
      [tampered.join("."), /signature/],
      [token(base, { alg: "none", kid: "k1" }), /algorithm/],
      [token(base, { alg: "RS256", kid: "k1" }, other), /signature/],
      [token(base, { alg: "RS256", kid: "unknown" }), /unknown key/],
    ];
    for (const [t, why] of cases) expect(await v.check(t)).toMatch(why);
  });
});

describe("private addresses", () => {
  test("loopback, private, link-local, CGNAT, reserved and their IPv6 forms are private; public ones are not", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "255.255.255.255", "224.0.0.1",
      "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "not-an-ip"]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "192.99.201.121", "2606:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });

  test("property: an IPv4 address and its IPv4-mapped IPv6 form always get the same answer", () => {
    fc.assert(fc.property(fc.ipV4(), (ip) => isPrivateAddress(ip) === isPrivateAddress(`::ffff:${ip}`)), { numRuns: 1000 });
  });

  test("property: every address in 10/8, 127/8, 192.168/16 and 169.254/16 is private", () => {
    const octet = fc.integer({ min: 0, max: 255 });
    fc.assert(fc.property(fc.constantFrom("10", "127", "192.168", "169.254"), octet, octet, octet, (pre, a, b, c) => {
      const parts = pre.split(".");
      const ip = [...parts, a, b, c].slice(0, 4).join(".");
      return isPrivateAddress(ip);
    }), { numRuns: 1000 });
  });

  test("a name resolving to any private address is private; an unresolvable name is refused", async () => {
    const check = new PrivateHostCheck(async (h) => {
      if (h === "public.test") return ["93.184.216.34"];
      if (h === "split.test") return ["93.184.216.34", "10.0.0.1"];
      throw new Error("ENOTFOUND");
    });
    expect(await check.isPrivate("public.test")).toBe(false);
    expect(await check.isPrivate("split.test")).toBe(true);
    expect(await check.isPrivate("nowhere.test")).toBe(true);
    expect(await check.isPrivate("localhost")).toBe(true);
    expect(await check.isPrivate("app.localhost")).toBe(true);
    expect(await check.isPrivate("[::1]")).toBe(true);
  });

  test("this machine's own public address is refused, by literal and by a name that resolves to it", async () => {
    const own = "198.100.1.1";
    const check = new PrivateHostCheck(async (h) => (h === "self.test" ? [own] : ["93.184.216.34"]), Date.now, (ip) => ip !== own);
    expect(await check.isPrivate(own)).toBe(true);
    expect(await check.isPrivate("self.test")).toBe(true);
    expect(await check.isPrivate("other.test")).toBe(false);
  });
});

// --- LiveView with a fake page ----------------------------------------------

let pageUrl = "https://public.test/";
const navigated: string[] = [];
const fakePage = {
  url: () => pageUrl,
  title: async () => "T",
  viewportSize: () => ({ width: 100, height: 50 }),
  screenshot: async () => Buffer.from("jpeg"),
  on: () => {}, off: () => {},
  mouse: { move: async () => {} },
};
const host = {
  getPage: async () => fakePage as never,
  navigate: async (u: string) => { navigated.push(u); pageUrl = u; return { success: true }; },
  engine: () => "firefox" as const,
  activity: () => {},
};
const resolver = async (h: string) => {
  if (h === "public.test") return ["93.184.216.34"];
  if (h === "inside.test") return ["10.0.0.5"];
  throw new Error("ENOTFOUND");
};
const pub = new LiveView(host, { public: CFG, verifier: new AccessVerifier(CFG, jwks), privateHosts: new PrivateHostCheck(resolver) });
const plain = new LiveView(host, { privateHosts: new PrivateHostCheck(resolver) });

let server: Server;
let plainServer: Server;
let base = "";
let plainBase = "";
beforeAll(async () => {
  server = createServer(async (req, res) => { if (!(await pub.handle(req, res))) { res.writeHead(200); res.end("daemon"); } });
  plainServer = createServer(async (req, res) => { if (!(await plain.handle(req, res))) { res.writeHead(200); res.end("daemon"); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  plainBase = `http://127.0.0.1:${(plainServer.address() as { port: number }).port}`;
});
afterAll(() => { server.close(); plainServer.close(); });

/** A request as the tunnel delivers it: the public Host plus Cloudflare's headers. */
const remote = (extra: Record<string, string> = {}) => ({ Host: CFG.host, "cf-ray": "abc-DEN", "cf-connecting-ip": "203.0.113.9", ...extra });

async function firstLines(res: Response, n: number): Promise<Array<Record<string, unknown>>> {
  const reader = res.body!.getReader();
  const out: Array<Record<string, unknown>> = [];
  let buf = "";
  while (out.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += new TextDecoder().decode(value);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0 && out.length < n) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  }
  await reader.cancel();
  return out;
}

describe("LiveView through the tunnel", () => {
  test("only /view answers: /command, /ping and / get 404 and never reach the daemon", async () => {
    for (const p of ["/command", "/ping", "/shutdown", "/"]) {
      const r = await fetch(base + p, { method: p === "/command" ? "POST" : "GET", headers: remote({ "cf-access-jwt-assertion": good() }) });
      expect(r.status).toBe(404);
      expect(await r.text()).not.toBe("daemon");
    }
    // The same paths from this machine still reach the daemon.
    expect(await (await fetch(base + "/ping")).text()).toBe("daemon");
  });

  test("the page itself needs a valid Access token", async () => {
    expect((await fetch(base + "/view", { headers: remote() })).status).toBe(403);
    expect((await fetch(base + "/view", { headers: remote({ "cf-access-jwt-assertion": "x.y.z" }) })).status).toBe(403);
    expect((await fetch(base + "/view", { headers: remote({ "cf-access-jwt-assertion": good() }) })).status).toBe(200);
    // The public Host without Cloudflare's headers is still a remote request.
    expect((await fetch(base + "/view", { headers: { Host: CFG.host } })).status).toBe(403);
  });

  test("a valid Access token does not replace the view key", async () => {
    const r = await fetch(base + "/view/stream", { headers: remote({ "cf-access-jwt-assertion": good() }) });
    expect(r.status).toBe(401);
  });

  test("a daemon with no public view refuses anything that came through Cloudflare", async () => {
    const key = plain.mint();
    const r = await fetch(plainBase + "/view/stream", { headers: { "x-cbrowser-view-key": key, "cf-ray": "abc", "cf-access-jwt-assertion": good() } });
    expect(r.status).toBe(403);
  });

  test("a remote viewer can't open a private address; a loopback viewer still can", async () => {
    const key = pub.mint();
    const nav = (url: string, headers: Record<string, string>) => fetch(base + "/view/input", {
      method: "POST",
      headers: { ...headers, "x-cbrowser-view-key": key, "Content-Type": "application/json" },
      body: JSON.stringify({ events: [{ k: "nav", url }] }),
    }).then((r) => r.json() as Promise<{ errors: string[] }>);
    navigated.length = 0;
    pageUrl = "https://public.test/";
    for (const u of ["127.0.0.1:8443", "http://localhost:31337/", "inside.test", "http://169.254.169.254/latest/", "http://[::1]:9222/", "nowhere.test"]) {
      const r = await nav(u, remote({ "cf-access-jwt-assertion": good() }));
      expect(r.errors.join(" ")).toMatch(/private network/);
    }
    expect(navigated).toEqual([]);
    const ok = await nav("public.test/page", remote({ "cf-access-jwt-assertion": good() }));
    expect(ok.errors).toEqual([]);
    expect(navigated).toEqual(["https://public.test/page"]);
    await nav("http://127.0.0.1:3000/", {});
    expect(navigated.at(-1)).toBe("http://127.0.0.1:3000/");
  });

  test("a remote viewer gets no pixels, address or title of a private page; a loopback viewer does", async () => {
    pageUrl = "http://127.0.0.1:3000/admin";
    const key = pub.mint();
    const r = await fetch(base + "/view/stream", { headers: remote({ "cf-access-jwt-assertion": good(), "x-cbrowser-view-key": key }) });
    expect(r.status).toBe(200);
    const lines = await firstLines(r, 2);
    expect(lines[0]).toEqual({ t: "meta", url: "", title: "" });
    expect(lines[1]).toEqual({ t: "blocked" });
    const local = await fetch(base + "/view/stream", { headers: { "x-cbrowser-view-key": key } });
    const llines = await firstLines(local, 2);
    expect(llines[0]).toEqual({ t: "meta", url: "http://127.0.0.1:3000/admin", title: "T" });
    expect(llines[1].t).toBe("frame");
    pageUrl = "https://public.test/";
  });

  test("input and layers on a private page are refused for a remote viewer", async () => {
    pageUrl = "http://10.0.0.7/";
    const key = pub.mint();
    const headers = remote({ "cf-access-jwt-assertion": good(), "x-cbrowser-view-key": key, "Content-Type": "application/json" });
    const r = await (await fetch(base + "/view/input", { method: "POST", headers, body: JSON.stringify({ events: [{ k: "move", x: 1, y: 1 }] }) })).json() as { applied: number; errors: string[] };
    expect(r.applied).toBe(0);
    expect(r.errors[0]).toMatch(/can't be used from the viewer/);
    expect((await fetch(base + "/view/layer", { method: "POST", headers, body: JSON.stringify({ name: "targets" }) })).status).toBe(409);
    pageUrl = "https://public.test/";
  });

  test("the public link is reported", () => {
    expect(pub.publicUrl()).toBe("https://view.example.test/view");
    expect(plain.publicUrl()).toBeNull();
  });
});
