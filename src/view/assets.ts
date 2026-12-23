/**
 * The live view page, its script and its style, served by the daemon as three
 * files (/view, /view/app.js, /view/app.css) under a self-only CSP.
 *
 * Kept as strings so tsc ships them in dist/ with no copy step. The script
 * uses no template literals, so it can sit inside one here.
 *
 * @copyright 2026 Alexandria Eden alexandria.shai.eden@gmail.com https://cbrowser.ai
 * @license MIT
 */

export const VIEW_HTML: string = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>cbrowser live view</title>
<link rel="stylesheet" href="/view/app.css">
<script src="/view/app.js" defer></script>
</head>
<body>
<header class="bar">
  <form class="bar__address" id="address-form">
    <button type="button" class="btn" id="back">Back</button>
    <button type="button" class="btn" id="reload">Reload</button>
    <label class="visually-hidden" for="address">Address</label>
    <input class="bar__input" id="address" name="address" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="Type an address">
    <button type="submit" class="btn btn--primary">Go</button>
  </form>
  <fieldset class="bar__layers">
    <legend class="bar__legend">Layers</legend>
    <label class="check"><input type="checkbox" id="layer-heatmap"> Heatmap</label>
    <label class="visually-hidden" for="persona">Heatmap persona</label>
    <select class="bar__select" id="persona"><option value="first-timer">first-timer</option></select>
    <label class="check"><input type="checkbox" id="layer-targets"> Click targets</label>
    <label class="check"><input type="checkbox" id="layer-clicks" checked> My clicks</label>
  </fieldset>
  <p class="bar__status" id="status" role="status" aria-live="polite">Connecting</p>
</header>
<main class="stage">
  <div class="screen" id="screen-wrap">
    <canvas class="screen__frame" id="screen" tabindex="0" width="1280" height="800"
      aria-label="Live browser screen. Clicks, scrolling and keys go to the page. Press Shift+Escape to leave."></canvas>
    <canvas class="screen__overlay" id="overlay" aria-hidden="true"></canvas>
  </div>
  <p class="note" id="layer-note" aria-live="polite"></p>
  <p class="hint">Keys go to the page while the screen has focus. Shift+Escape moves you to the address field. The agent can drive this page at the same time.</p>
  <noscript><p class="note">The live view needs JavaScript.</p></noscript>
</main>
</body>
</html>
`;

export const VIEW_CSS: string = `:root {
  color-scheme: light dark;
  --bg: #f6f7f9;
  --surface: #ffffff;
  --text: #16181d;
  --muted: #4b5262;
  --border: #c9ced8;
  --accent: #1d4ed8;
  --accent-text: #ffffff;
  --focus: #1d4ed8;
  --danger: #b42318;
  --screen-bg: #e3e6ec;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f1115;
    --surface: #181b21;
    --text: #eef0f4;
    --muted: #b3b9c6;
    --border: #3a404c;
    --accent: #8ab4ff;
    --accent-text: #0f1115;
    --focus: #8ab4ff;
    --danger: #ff8a80;
    --screen-bg: #22262e;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font: 15px/1.45 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
.visually-hidden {
  position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.bar {
  display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center;
  padding: 8px 16px; background: var(--surface); border-bottom: 1px solid var(--border);
}
.bar__address { display: flex; gap: 6px; flex: 1 1 420px; min-width: 0; }
.bar__input, .bar__select {
  min-height: 36px; padding: 4px 10px; border: 1px solid var(--border); border-radius: 6px;
  background: var(--bg); color: var(--text); font: inherit;
}
.bar__input { flex: 1 1 auto; min-width: 0; }
.bar__layers {
  display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center;
  margin: 0; padding: 0; border: 0;
}
.bar__legend { float: left; margin-right: 4px; padding: 0; color: var(--muted); font-size: 13px; }
.bar__status { margin: 0; color: var(--muted); font-size: 13px; }
.bar__status--bad { color: var(--danger); }
.btn {
  min-height: 36px; min-width: 44px; padding: 4px 12px; border: 1px solid var(--border); border-radius: 6px;
  background: var(--surface); color: var(--text); font: inherit; cursor: pointer;
}
.btn--primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
.check { display: inline-flex; gap: 6px; align-items: center; min-height: 36px; cursor: pointer; }
.check input { width: 18px; height: 18px; }
.btn:focus-visible, .bar__input:focus-visible, .bar__select:focus-visible, .check input:focus-visible {
  outline: 3px solid var(--focus); outline-offset: 2px;
}
.stage { padding: 12px 16px 24px; }
.screen {
  position: relative; width: 100%; max-width: 1600px; margin: 0 auto;
  background: var(--screen-bg); border: 1px solid var(--border); border-radius: 6px; overflow: hidden;
}
.screen__frame { display: block; width: 100%; height: auto; cursor: default; touch-action: none; }
.screen__frame:focus-visible { outline: 3px solid var(--focus); outline-offset: -3px; }
.screen__overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.note, .hint { max-width: 1600px; margin: 8px auto 0; color: var(--muted); font-size: 13px; }
@media (prefers-reduced-motion: reduce) {
  * { scroll-behavior: auto; }
}
`;

export const VIEW_JS: string = `"use strict";
(function () {
  var KEY_HEADER = "x-cbrowser-view-key";
  var key = readKey();
  var screen = document.getElementById("screen");
  var overlay = document.getElementById("overlay");
  var ctx = screen.getContext("2d");
  var octx = overlay.getContext("2d");
  var statusEl = document.getElementById("status");
  var noteEl = document.getElementById("layer-note");
  var address = document.getElementById("address");
  var personaSel = document.getElementById("persona");
  var heatBox = document.getElementById("layer-heatmap");
  var targetsBox = document.getElementById("layer-targets");
  var clicksBox = document.getElementById("layer-clicks");
  var reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  var view = { w: 1280, h: 800 };
  var latest = null;
  var decoding = false;
  var stopped = false;
  var retry = 1000;
  var pending = [];
  var flushScheduled = false;
  var held = {};
  var clicks = [];
  var layers = { heatmap: null, targets: null };
  var layerTimer = null;
  var heatBusy = false;

  function readKey() {
    var k = null;
    var m = /(?:^#|&)k=([A-Za-z0-9_-]+)/.exec(location.hash);
    if (m) {
      k = m[1];
      try { sessionStorage.setItem("cbrowser-view-key", k); } catch (e) { /* storage blocked */ }
      history.replaceState(null, "", "/view");
    } else {
      try { k = sessionStorage.getItem("cbrowser-view-key"); } catch (e) { k = null; }
    }
    return k;
  }

  function setStatus(text, bad) {
    statusEl.textContent = text;
    statusEl.classList.toggle("bar__status--bad", !!bad);
  }

  function headers(json) {
    var h = {};
    h[KEY_HEADER] = key || "";
    if (json) h["Content-Type"] = "application/json";
    return h;
  }

  // ---- frames -------------------------------------------------------------
  function b64ToBlob(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: "image/jpeg" });
  }

  function showFrame(msg) {
    latest = msg;
    if (decoding) return;
    decoding = true;
    var m = latest;
    latest = null;
    createImageBitmap(b64ToBlob(m.d)).then(function (bmp) {
      if (screen.width !== bmp.width || screen.height !== bmp.height) {
        screen.width = bmp.width;
        screen.height = bmp.height;
      }
      view.w = m.w || view.w;
      view.h = m.h || view.h;
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      drawOverlay();
    }).catch(function () { /* a bad frame is skipped */ }).then(function () {
      decoding = false;
      if (latest) showFrame(latest);
    });
  }

  function handle(msg) {
    if (msg.t === "frame") {
      if (statusEl.textContent === "This page is not shown in the viewer") setStatus("Live");
      showFrame(msg);
      return;
    }
    if (msg.t === "meta") {
      if (document.activeElement !== address) address.value = msg.url || "";
      document.title = (msg.title ? msg.title + " - " : "") + "cbrowser live view";
      scheduleLayers(400);
      return;
    }
    if (msg.t === "blocked") {
      // No pixels of a file:, data: or browser page are sent; say why.
      ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
      ctx.fillRect(0, 0, screen.width, screen.height);
      ctx.fillStyle = getComputedStyle(document.body).color;
      ctx.font = Math.round(screen.width / 48) + "px system-ui, sans-serif";
      ctx.fillText("This page is not shown in the viewer: only http and https pages are.", screen.width * 0.05, screen.height * 0.45);
      ctx.fillText("Type an http or https address above to leave it.", screen.width * 0.05, screen.height * 0.45 + screen.width / 30);
      address.value = "";
      layers.heatmap = null;
      layers.targets = null;
      drawOverlay();
      setStatus("This page is not shown in the viewer", true);
      return;
    }
    if (msg.t === "end" && msg.reason === "stopped") {
      stopped = true;
      setStatus("This view was stopped. Run cbrowser view for a new link.", true);
    }
  }

  function connect() {
    if (!key) { setStatus("No view key in this link. Run cbrowser view for a new link.", true); return; }
    fetch("/view/stream", { headers: headers(false), cache: "no-store" }).then(function (res) {
      if (res.status === 401) { stopped = true; setStatus("This link is not valid any more. Run cbrowser view again.", true); return; }
      if (!res.ok || !res.body) throw new Error("stream " + res.status);
      setStatus("Live");
      retry = 1000;
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = "";
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return;
          buf += dec.decode(r.value, { stream: true });
          var nl;
          while ((nl = buf.indexOf("\\n")) >= 0) {
            var line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line) { try { handle(JSON.parse(line)); } catch (e) { /* skip */ } }
          }
          return pump();
        });
      }
      return pump();
    }).catch(function () { /* reconnect below */ }).then(function () {
      if (stopped) return;
      setStatus("Reconnecting", true);
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 5000);
    });
  }

  // ---- input --------------------------------------------------------------
  function queue(ev) {
    if (ev.k === "move" && pending.length && pending[pending.length - 1].k === "move") pending[pending.length - 1] = ev;
    else pending.push(ev);
    if (!flushScheduled) { flushScheduled = true; requestAnimationFrame(flush); }
  }

  // One batch in flight at a time. Parallel POSTs can reach the daemon out of
  // order (a browser opens several connections), and a Shift down landing
  // after the letter it was meant to change is a wrong keystroke.
  var sending = false;
  function flush() {
    flushScheduled = false;
    if (sending || !pending.length || stopped) return;
    sending = true;
    var events = pending.splice(0, 200);
    fetch("/view/input", { method: "POST", headers: headers(true), body: JSON.stringify({ events: events }) })
      .then(function (res) {
        if (res.status === 401) { stopped = true; setStatus("This link is not valid any more. Run cbrowser view again.", true); return null; }
        return res.json();
      })
      .then(function (r) {
        if (r && r.errors && r.errors.length) setStatus(r.errors[0], true);
        else if (r && !stopped) setStatus("Live");
      })
      .catch(function () { setStatus("Input did not reach the browser", true); })
      .then(function () {
        sending = false;
        if (pending.length) flush();
      });
  }

  function toView(e) {
    var r = screen.getBoundingClientRect();
    var x = (e.clientX - r.left) / r.width * view.w;
    var y = (e.clientY - r.top) / r.height * view.h;
    return { x: Math.max(0, Math.min(view.w - 1, Math.round(x))), y: Math.max(0, Math.min(view.h - 1, Math.round(y))) };
  }

  var BUTTON = ["left", "middle", "right"];
  screen.addEventListener("pointerdown", function (e) {
    screen.focus();
    screen.setPointerCapture(e.pointerId);
    var p = toView(e);
    queue({ k: "down", x: p.x, y: p.y, b: BUTTON[e.button] || "left" });
    clicks.push({ x: p.x, y: p.y, t: Date.now() });
    if (clicks.length > 20) clicks.shift();
    drawOverlay();
    e.preventDefault();
  });
  screen.addEventListener("pointermove", function (e) {
    var p = toView(e);
    queue({ k: "move", x: p.x, y: p.y });
  });
  screen.addEventListener("pointerup", function (e) {
    var p = toView(e);
    queue({ k: "up", x: p.x, y: p.y, b: BUTTON[e.button] || "left" });
    scheduleLayers(1200);
  });
  screen.addEventListener("contextmenu", function (e) { e.preventDefault(); });
  screen.addEventListener("wheel", function (e) {
    e.preventDefault();
    var p = toView(e);
    var unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? view.h : 1;
    queue({ k: "wheel", x: p.x, y: p.y, dx: Math.round(e.deltaX * unit), dy: Math.round(e.deltaY * unit) });
    scheduleLayers(800);
  }, { passive: false });

  function plain(e) { return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey; }
  screen.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && e.shiftKey) { e.preventDefault(); address.focus(); address.select(); return; }
    if (e.isComposing) return;
    e.preventDefault();
    if (plain(e)) { queue({ k: "text", s: e.key }); }
    else if (!held[e.key]) { held[e.key] = true; queue({ k: "key", a: "down", key: e.key }); }
    else { queue({ k: "key", a: "down", key: e.key }); }
    scheduleLayers(1200);
  });
  screen.addEventListener("keyup", function (e) {
    if (held[e.key]) { e.preventDefault(); delete held[e.key]; queue({ k: "key", a: "up", key: e.key }); }
  });
  screen.addEventListener("blur", function () {
    Object.keys(held).forEach(function (k) { queue({ k: "key", a: "up", key: k }); });
    held = {};
  });
  screen.addEventListener("paste", function (e) {
    var text = e.clipboardData && e.clipboardData.getData("text/plain");
    if (text) { e.preventDefault(); queue({ k: "text", s: text.slice(0, 1000) }); }
  });

  document.getElementById("address-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var url = address.value.trim();
    if (!url) return;
    setStatus("Opening " + url);
    queue({ k: "nav", url: url });
    screen.focus();
  });
  document.getElementById("back").addEventListener("click", function () { queue({ k: "back" }); });
  document.getElementById("reload").addEventListener("click", function () { queue({ k: "reload" }); });

  // ---- layers -------------------------------------------------------------
  function scheduleLayers(ms) {
    if (!heatBox.checked && !targetsBox.checked) return;
    clearTimeout(layerTimer);
    layerTimer = setTimeout(refreshLayers, ms);
  }

  function postLayer(body) {
    return fetch("/view/layer", { method: "POST", headers: headers(true), body: JSON.stringify(body) })
      .then(function (res) { return res.json().then(function (j) { return { ok: res.ok, status: res.status, body: j }; }); });
  }

  function refreshLayers() {
    if (targetsBox.checked) {
      postLayer({ name: "targets" }).then(function (r) {
        if (r.ok) { layers.targets = r.body; drawOverlay(); describe(); }
      }).catch(function () { /* next settle retries */ });
    }
    if (heatBox.checked && !heatBusy) {
      heatBusy = true;
      describe("Computing heatmap for " + personaSel.value);
      postLayer({ name: "heatmap", persona: personaSel.value }).then(function (r) {
        if (r.ok) { layers.heatmap = r.body; drawOverlay(); }
        describe(r.ok ? null : (r.body && r.body.error));
      }).catch(function () { describe("Heatmap failed"); }).then(function () { heatBusy = false; });
    }
  }

  function describe(override) {
    if (override) { noteEl.textContent = override; return; }
    var parts = [];
    var hm = layers.heatmap;
    if (heatBox.checked && hm) {
      parts.push("Heatmap: " + hm.persona + ", " + (hm.model === "visual-only" ? "colour pop-out only (no page structure found)" : "page structure plus visuals") + ", " + hm.computeMs + " ms");
    }
    var tg = layers.targets;
    if (targetsBox.checked && tg) {
      parts.push(tg.boxes.length + " click targets in view, " + tg.small + " under 24 by 24 px (outlined dashed; may still pass by spacing)");
    }
    noteEl.textContent = parts.join(". ");
  }

  function heatColor(v) {
    var r = Math.round(255 * Math.min(1, v * 2));
    var g = Math.round(255 * Math.max(0, 1 - Math.abs(v - 0.5) * 2));
    var b = Math.round(255 * Math.max(0, 1 - v * 2));
    return "rgba(" + r + "," + g + "," + b + "," + (0.12 + v * 0.45).toFixed(3) + ")";
  }

  function drawOverlay() {
    var r = overlay.getBoundingClientRect();
    var dpr = window.devicePixelRatio || 1;
    var W = Math.max(1, Math.round(r.width * dpr));
    var H = Math.max(1, Math.round(r.height * dpr));
    if (overlay.width !== W || overlay.height !== H) { overlay.width = W; overlay.height = H; }
    octx.clearRect(0, 0, W, H);
    var sx = W / view.w;
    var sy = H / view.h;

    var hm = layers.heatmap;
    if (heatBox.checked && hm && hm.rows && hm.cols) {
      var cw = W / hm.cols;
      var ch = H / hm.rows;
      for (var row = 0; row < hm.rows; row++) {
        for (var col = 0; col < hm.cols; col++) {
          var v = hm.cells[row * hm.cols + col];
          if (v < 0.08) continue;
          octx.fillStyle = heatColor(v);
          octx.fillRect(col * cw, row * ch, Math.ceil(cw), Math.ceil(ch));
        }
      }
    }

    var tg = layers.targets;
    if (targetsBox.checked && tg) {
      var tsx = W / (tg.vw || view.w);
      var tsy = H / (tg.vh || view.h);
      octx.lineWidth = 2 * dpr;
      tg.boxes.forEach(function (b) {
        octx.setLineDash(b.small ? [6 * dpr, 4 * dpr] : []);
        octx.strokeStyle = b.small ? "rgba(220,38,38,0.95)" : "rgba(37,99,235,0.85)";
        octx.strokeRect(b.x * tsx, b.y * tsy, b.w * tsx, b.h * tsy);
      });
      octx.setLineDash([]);
    }

    if (clicksBox.checked) {
      var now = Date.now();
      clicks = clicks.filter(function (c) { return now - c.t < 4000; });
      clicks.forEach(function (c, i) {
        var age = reduceMotion ? 0 : (now - c.t) / 4000;
        octx.strokeStyle = "rgba(234,88,12," + (1 - age * 0.8).toFixed(2) + ")";
        octx.lineWidth = 3 * dpr;
        octx.beginPath();
        octx.arc(c.x * sx, c.y * sy, 14 * dpr, 0, Math.PI * 2);
        octx.stroke();
        octx.fillStyle = octx.strokeStyle;
        octx.font = (12 * dpr) + "px system-ui, sans-serif";
        octx.fillText(String(i + 1), c.x * sx + 16 * dpr, c.y * sy - 10 * dpr);
      });
      if (clicks.length && !reduceMotion) requestAnimationFrame(drawOverlay);
    }
  }

  heatBox.addEventListener("change", function () { if (!heatBox.checked) layers.heatmap = null; drawOverlay(); describe(); scheduleLayers(0); });
  targetsBox.addEventListener("change", function () { if (!targetsBox.checked) layers.targets = null; drawOverlay(); describe(); scheduleLayers(0); });
  clicksBox.addEventListener("change", drawOverlay);
  personaSel.addEventListener("change", function () { scheduleLayers(0); });
  window.addEventListener("resize", drawOverlay);

  function loadPersonas() {
    if (!key) return;
    fetch("/view/personas", { headers: headers(false) }).then(function (res) { return res.ok ? res.json() : null; }).then(function (j) {
      if (!j || !j.personas) return;
      var current = personaSel.value;
      personaSel.textContent = "";
      j.personas.forEach(function (name) {
        var o = document.createElement("option");
        o.value = name;
        o.textContent = name;
        if (name === current) o.selected = true;
        personaSel.appendChild(o);
      });
    }).catch(function () { /* keep the default */ });
  }

  connect();
  loadPersonas();
})();
`;
