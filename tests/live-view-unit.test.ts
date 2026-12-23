/**
 * LiveView revocation races and URL rules, with a fake page (no browser).
 *
 * Cross-vendor audit 2026-12-23: a key was checked only when a request
 * arrived, so `view --stop` did not stop a stream still waiting for the page,
 * or an input batch already queued behind another.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import fc from "fast-check";
import { LiveView, normalizeAddress, viewable } from "../src/view/live-view.js";

let releasePage: () => void = () => {};
let pageGate: Promise<void> = Promise.resolve();
const moves: Array<[number, number]> = [];
const fakePage = {
  url: () => "https://example.test/",
  mouse: { move: async (x: number, y: number) => { moves.push([x, y]); } },
};
const lv = new LiveView({
  getPage: async () => { await pageGate; return fakePage as never; },
  navigate: async () => ({ success: true }),
  engine: () => "chromium",
  activity: () => {},
});

let server: Server;
let base = "";
beforeAll(async () => {
  server = createServer((req, res) => { void lv.handle(req, res); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => server.close());

function hold(): void {
  pageGate = new Promise<void>((r) => { releasePage = r; });
}

const post = (key: string, events: unknown[]) => fetch(`${base}/view/input`, {
  method: "POST",
  headers: { "x-cbrowser-view-key": key, "Content-Type": "application/json" },
  body: JSON.stringify({ events }),
});

describe("live view revocation", () => {
  test("a stream still waiting for the page when view --stop runs gets 401, not frames", async () => {
    const key = lv.mint();
    hold();
    const pending = fetch(`${base}/view/stream`, { headers: { "x-cbrowser-view-key": key } });
    await new Promise((r) => setTimeout(r, 50));
    lv.stop();
    releasePage();
    expect((await pending).status).toBe(401);
  });

  test("an input batch queued before view --stop does not run after it", async () => {
    const key = lv.mint();
    hold();
    const first = post(key, [{ k: "move", x: 1, y: 1 }]);
    await new Promise((r) => setTimeout(r, 50));
    const second = post(key, [{ k: "move", x: 2, y: 2 }]);
    await new Promise((r) => setTimeout(r, 50));
    lv.stop();
    releasePage();
    await first;
    expect((await second).status).toBe(401);
    expect(moves.some(([x]) => x === 2)).toBe(false);
  });
});

describe("live view URL rules", () => {
  test("only http(s) addresses survive normalizeAddress; bare host:port gets https", () => {
    expect(normalizeAddress("example.com")).toBe("https://example.com/");
    expect(normalizeAddress("localhost:3000/x")).toBe("https://localhost:3000/x");
    for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "view-source:http://a/", "data:text/html,x", "chrome://version", "blob:http://a/1"]) {
      expect(normalizeAddress(bad)).toBeNull();
    }
  });

  test("property: whatever normalizeAddress returns is a page viewable() accepts", () => {
    fc.assert(fc.property(fc.string({ maxLength: 60 }), (s) => {
      const out = normalizeAddress(s);
      return out === null || viewable(out);
    }), { numRuns: 1000 });
  });

  test("viewable: http, https and about:blank only", () => {
    expect(viewable("https://a.test/")).toBe(true);
    expect(viewable("http://127.0.0.1:1/")).toBe(true);
    expect(viewable("about:blank")).toBe(true);
    for (const bad of ["file:///", "data:text/html,x", "view-source:https://a/", "chrome://settings", "about:config", "not a url"]) {
      expect(viewable(bad)).toBe(false);
    }
  });
});
