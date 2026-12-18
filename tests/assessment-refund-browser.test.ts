/**
 * site_cognitive_assessment flags a run that never reached the site as isError.
 *
 * isError is the only thing the hosted tier gate refunds on (tier-gate.ts). A
 * BLOCKED or ERROR run used to come back as a plain result, so it stayed billed:
 * on 2026-12-10 a paying account was charged 5 credits each for five runs that
 * saw only a Cloudflare challenge, a TLS failure or a refused proxy.
 * cognitive_effort already returned isError for a blocked page.
 *
 * Real browser, local pages: a challenge page (BLOCKED), a closed port (ERROR),
 * and an ordinary page as the control, which must not be flagged.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ORIGINAL_DATA_DIR = process.env.CBROWSER_DATA_DIR;
const dataDir = mkdtempSync(join(tmpdir(), "cbrowser-assess-refund-"));
process.env.CBROWSER_DATA_DIR = dataDir;

const { registerAuditTools } = await import("../src/mcp-tools/base/audit-tools.js");

type Result = { isError?: boolean; content: Array<{ text: string }> };
type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<Result>;
const handlers: Record<string, Handler> = {};
registerAuditTools({ registerTool: (name: string, _c: unknown, h: Handler) => { handlers[name] = h; } } as never);

const CHALLENGE = `<!doctype html><html lang="en"><head><title>Attention Required! | Cloudflare</title></head>
<body><h1>Sorry, you have been blocked</h1><p>You are unable to access this site.</p></body></html>`;
// Big enough not to read as an empty page (the gate counts fewer than 5
// controls with under 100 characters of text as empty).
const ORDINARY = `<!doctype html><html lang="en"><head><title>Plain shop</title></head><body>
<header><nav><a href="/">Home</a> <a href="/about">About</a> <a href="/cups">Cups</a> <a href="/care">Care</a></nav></header>
<main><h1>Handmade cups</h1>
<p>Stoneware cups, glazed and fired in small batches in our studio. Each one holds about
three hundred millilitres and is safe in the dishwasher and the microwave.</p>
<p>Orders ship within three working days. Returns are free for thirty days.</p>
<a href="/buy">Buy a cup</a> <button type="button">Add to basket</button></main></body></html>`;

let server: ReturnType<typeof Bun.serve>;
let base = "";
let deadPort = 0;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const html = path.startsWith("/challenge") ? CHALLENGE : ORDINARY;
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  deadPort = probe.port as number;
  probe.stop(true);
});

afterAll(() => {
  server?.stop(true);
  rmSync(dataDir, { recursive: true, force: true });
  if (ORIGINAL_DATA_DIR === undefined) delete process.env.CBROWSER_DATA_DIR;
  else process.env.CBROWSER_DATA_DIR = ORIGINAL_DATA_DIR;
});

const TIMEOUT = 120_000;

async function assess(url: string, extra: Record<string, unknown> = {}): Promise<{ isError: boolean; result: string }> {
  const answer = await handlers.site_cognitive_assessment({ url, personas: "first-timer", ...extra }, {});
  const body = JSON.parse(answer.content[0].text) as { result: string };
  return { isError: answer.isError === true, result: body.result };
}

describe("site_cognitive_assessment refund flag", () => {
  test("a bot-challenge page is BLOCKED and isError", async () => {
    expect(await assess(`${base}/challenge`)).toEqual({ isError: true, result: "BLOCKED" });
  }, TIMEOUT);

  test("a site that cannot be reached is ERROR and isError", async () => {
    expect(await assess(`http://127.0.0.1:${deadPort}/`)).toEqual({ isError: true, result: "ERROR" });
  }, TIMEOUT);

  test("control: an ordinary page that loads is not flagged, whatever it scores", async () => {
    const r = await assess(`${base}/`, { threshold: 0 });
    expect(["COMPLETE", "UNQUALIFIED"]).toContain(r.result);
    expect(r.isError).toBe(false);
  }, TIMEOUT);
});
