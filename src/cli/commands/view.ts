/**
 * `cbrowser view`: open the daemon's browser, live, in your own browser, and
 * drive it with the mouse and keyboard. See src/view/live-view.ts.
 *
 *   cbrowser view [url]      start the daemon if needed, mint a view link, open it
 *   cbrowser view --no-open  print the link instead of opening it
 *   cbrowser view --status   how many links and viewers are live
 *   cbrowser view --stop     revoke every view link and close every viewer
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { userInfo } from "node:os";
import { getPaths } from "../../config.js";
import { getDaemonState, isDaemonRunning, sendToDaemon, startDaemon } from "../../daemon.js";
import type { PreBrowserContext } from "../context.js";

/**
 * The link goes to the browser through a 0600 file, never as an argument: an
 * argument list is readable by every local user (ps), and the link is the key
 * to the browser. The file sends the browser on to the link, fragment included.
 */
export function writeLauncher(dataDir: string, url: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "view-open.html");
  const safe = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  const html = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">` +
    `<meta http-equiv="refresh" content="0;url=${safe}"><title>Opening cbrowser live view</title></head>` +
    `<body><p><a href="${safe}">Open the cbrowser live view</a></p></body></html>\n`;
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, html, { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
  return path;
}

function openInBrowser(file: string): boolean {
  const target = `file://${file}`;
  let cmd: string;
  let args: string[];
  if (process.platform === "darwin") { cmd = "open"; args = [target]; }
  else if (process.platform === "win32") { cmd = "cmd"; args = ["/c", "start", "", file]; }
  else {
    // No display, no browser to open: the printed link is the way in.
    if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) return false;
    cmd = "xdg-open"; args = [target];
  }
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => { /* no opener installed; the link is printed */ });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export async function runViewCommand(ctx: PreBrowserContext): Promise<void> {
  const { args, options } = ctx;
  const port = parseInt(options.port as string) || 9222;

  if (options.stop === true || options.status === true) {
    if (!(await isDaemonRunning())) {
      console.log("No daemon is running, so no view is open.");
      return;
    }
    if (options.stop === true) rmSync(join(getPaths().dataDir, "view-open.html"), { force: true });
    const r = await sendToDaemon(options.stop === true ? "viewStop" : "viewStatus");
    if (!r.success) { console.error(`Error: ${r.error}`); process.exit(1); }
    const v = r.result as { revoked?: number; streams?: number; keys?: number; viewers?: number };
    if (options.stop === true) console.log(`Stopped: ${v.revoked} view link(s) revoked, ${v.streams} viewer(s) closed.`);
    else console.log(`${v.keys} view link(s) valid, ${v.viewers} viewer(s) connected.`);
    process.exit(0);
  }

  if (!(await isDaemonRunning())) {
    const started = await startDaemon(port);
    if (!started.success) { console.error(`Error: ${started.message}`); process.exit(1); }
    console.log(`${started.message}. For another browser, device or size, stop it and run cbrowser daemon start with those flags first.`);
  }

  const url = args[0];
  if (url) {
    const nav = await sendToDaemon("navigate", { url });
    if (!nav.success) { console.error(`Error: ${nav.error}`); process.exit(1); }
  }

  const r = await sendToDaemon("viewStart");
  if (!r.success) { console.error(`Error: ${r.error}`); process.exit(1); }
  const { key, publicUrl } = r.result as { key: string; publicUrl?: string | null };
  const state = getDaemonState();
  const local = `http://127.0.0.1:${state?.port ?? port}/view#k=${key}`;
  // The same key opens both: the public name goes through Cloudflare Access first.
  const link = publicUrl ? `${publicUrl}#k=${key}` : local;
  const launcher = writeLauncher(getPaths().dataDir, link);

  const opened = options.open !== false && openInBrowser(launcher);
  if (publicUrl) {
    console.log(opened ? "Opening the live view in your browser." : "Open this link in any browser:");
    console.log(`  ${link}`);
    console.log(`On this machine: ${local}`);
    console.log("The public link asks for your Cloudflare Access sign-in first, then this key. It can't open pages on this machine or a private network. It lasts 12 hours, or until cbrowser view --stop or the daemon stops.");
  } else {
    console.log(opened ? "Opening the live view in your browser." : "Open this link in a browser on this machine:");
    console.log(`  ${link}`);
    console.log("Anyone with this link can drive the browser. It answers only on 127.0.0.1 (reach it from elsewhere through an SSH forward) and lasts 12 hours, or until cbrowser view --stop or the daemon stops.");
    const ssh = sshTunnelHint(state?.port ?? port);
    if (ssh) console.log(ssh);
  }
  // The daemon this run may have started holds a log pipe open in this process.
  process.exit(0);
}

/**
 * Over SSH, the browser that opens the link is on the user's own machine, where
 * 127.0.0.1 is not this box. A local port forward makes it so, and keeps the
 * view off every public interface (the Host check accepts the forwarded name).
 */
export function sshTunnelHint(port: number, env: NodeJS.ProcessEnv = process.env, user = safeUser()): string | null {
  const conn = env.SSH_CONNECTION;
  if (!conn) return null;
  const serverIp = conn.trim().split(/\s+/)[2];
  if (!serverIp) return null;
  const host = serverIp.includes(":") ? `[${serverIp}]` : serverIp;
  return `You are on SSH. On your own machine run this, then open the link there:\n  ssh -N -L ${port}:127.0.0.1:${port} ${user ? `${user}@` : ""}${host}`;
}

function safeUser(): string {
  try { return userInfo().username; } catch { return ""; }
}
