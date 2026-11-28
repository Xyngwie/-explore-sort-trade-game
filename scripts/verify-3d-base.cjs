/**
 * 3D base (docs/3D_RENDERING_PLAN_V0.md PR-1; 5・8・11 = 神宮決定 2026-11-28): the 「2D｜3D」 toggle (probe screen `?view3d=probe`),
 * default 2D, hidden during the #332 onboarding, a separate WebGL canvas under the 2D one with a transparent hole,
 * the choice kept under `estg.view3d` (never in the save), save/checkpoint untouched, and the automatic 2D fallback
 * (WebGL unavailable / slow). Software WebGL (SwiftShader) stands in for a GPU. Needs built trade (VITE_BASE=/-explore-sort-trade-game/).
 */
const assert = require("node:assert/strict"), fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = path.resolve(__dirname, ".."), prefix = "/-explore-sort-trade-game/";
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".mp3": "audio/mpeg", ".json": "application/json" };
const CONFIGS = [
  { name: "pc-1280x900@1", viewport: { width: 1280, height: 900 }, dpr: 1, touch: false },
  { name: "phone-390x844@3", viewport: { width: 390, height: 844 }, dpr: 3, touch: true },
];
(async () => {
  const server = http.createServer((req, res) => {
    let s = new URL(req.url, "http://local").pathname;
    if (!s.startsWith(prefix)) return res.writeHead(404).end();
    s = s.slice(prefix.length);
    const dir = path.join(root, "packages", "trade", "dist");
    let f = path.resolve(dir, s || "index.html");
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, "index.html");
    if (!f.startsWith(dir + "/") || !fs.existsSync(f) || !fs.statSync(f).isFile()) return res.writeHead(404).end();
    res.setHeader("Content-Type", TYPES[path.extname(f)] || "text/html");
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const local = `http://127.0.0.1:${server.address().port}${prefix}`;
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  const results = [], K = "wreckline.hubSave.v3", CK = "estg.sortieCheckpoint";
  try {
    for (const cfg of CONFIGS) {
      const mk = async (init) => {
        const ctx = await b.newContext({ viewport: cfg.viewport, deviceScaleFactor: cfg.dpr, isMobile: cfg.touch, hasTouch: cfg.touch });
        if (init) await ctx.addInitScript(init);
        const p = await ctx.newPage(); const errors = []; p.on("pageerror", (e) => errors.push(String(e))); p.on("dialog", (d) => d.accept());
        return { ctx, p, errors };
      };
      const settle = (p) => p.waitForFunction(() => !document.getElementById("play-log-blocker"), null, { timeout: 15000 });
      const press = async (p, sel) => { const bb = await p.locator(sel).boundingBox(); const x = bb.x + bb.width / 2, y = bb.y + bb.height / 2; if (cfg.touch) await p.touchscreen.tap(x, y); else await p.mouse.click(x, y); };
      // Create a hub save on the existing page, then finish or keep the #332 intro.
      const seed = async (p, finished) => {
        await p.goto(local); await p.waitForFunction((k) => !!localStorage.getItem(k), K);
        await p.evaluate(([k, fin]) => { const s = JSON.parse(localStorage.getItem(k)); s.hub.newGameIntro = { ...s.hub.newGameIntro, initialOpened: 10 }; if (fin) s.hub.newGameIntro.firstSortie = { nonce: "n", leaderId: "l", circuitId: "c" }; else delete s.hub.newGameIntro.firstSortie; localStorage.setItem(k, JSON.stringify(s)); }, [K, finished]);
        await p.waitForTimeout(1500);
      };
      const open = async (p, q) => { await p.goto(local + "canvas/" + q); await p.waitForFunction(() => !!window.__wlCanvas, null, { timeout: 15000 }); await settle(p); await p.waitForTimeout(300); };
      const st = (p) => p.evaluate(() => { const t = document.getElementById("wl-view3d-toggle"), g = document.getElementById("wl-gl"); return { toggle: !!t && !t.hidden, shown: !!t && t.getBoundingClientRect().width > 0, mode: t && t.dataset.mode, fallback: t ? t.dataset.fallback || null : null, gl: g ? g.dataset.gl : null, frames: g ? +g.dataset.frames || 0 : 0, dprCap: g ? g.dataset.dprCap : null, toast: (() => { const x = document.getElementById("wl-view3d-toast"); return x && !x.hidden ? x.dataset.reason : null; })(), pref: localStorage.getItem("estg.view3d"), sess: sessionStorage.getItem("estg.view3d.fallback") }; });
      const saveState = (p) => p.evaluate(([k, c]) => JSON.stringify([localStorage.getItem(k), localStorage.getItem(c)]), [K, CK]);

      // A. software WebGL allowed (test hook), full flow
      {
        const { ctx, p, errors } = await mk(() => { window.__estgView3dTest = { allowSoftware: true }; });
        await seed(p, false);
        await open(p, "");
        let s = await st(p); assert.deepEqual([s.toggle, s.shown, s.gl], [false, false, null], `${cfg.name}: no probe → no toggle, no GL`);
        await open(p, "?view3d=probe");
        s = await st(p); assert.equal(s.toggle, false, `${cfg.name}: no toggle during #332 onboarding`); assert.equal(s.shown, false, `${cfg.name}: toggle really invisible during onboarding`); assert.equal(s.gl, null);
        await seed(p, true);
        await open(p, "?view3d=probe");
        s = await st(p); assert.deepEqual([s.toggle, s.shown, s.mode, s.gl, s.pref], [true, true, "2d", null, null], `${cfg.name}: toggle shown after onboarding, default 2D`);
        const save0 = await saveState(p);
        await press(p, "#wl-view3d-toggle button[data-mode=\"3d\"]");
        await p.waitForFunction(() => { const g = document.getElementById("wl-gl"); return g && +g.dataset.frames > 8; }, null, { timeout: 30000 });
        s = await st(p); assert.ok(["webgl2", "webgl1"].includes(s.gl), `${cfg.name}: WebGL opened ${s.gl}`); assert.equal(s.mode, "3d"); assert.equal(s.pref, "3d", "choice stored under estg.view3d");
        const geo = await p.evaluate(() => { const g = document.getElementById("wl-gl"), t = document.getElementById("wl-canvas"), r = g.getBoundingClientRect(); return { r: { x: r.x, y: r.y, w: r.width, h: r.height }, below: !!(g.compareDocumentPosition(t) & Node.DOCUMENT_POSITION_FOLLOWING), pe: getComputedStyle(g).pointerEvents, inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight }; });
        assert.ok(geo.below && geo.pe === "none" && geo.inside && geo.r.w > 100 && geo.r.h > 100, `${cfg.name}: separate GL canvas under the 2D one ${JSON.stringify(geo)}`);
        const alpha = await p.evaluate((g) => { const c = document.getElementById("wl-canvas"), d = c.width / innerWidth, x = Math.round((g.x + g.w / 2) * d), y = Math.round((g.y + g.h / 2) * d); return c.getContext("2d").getImageData(x, y, 1, 1).data[3]; }, geo.r);
        assert.equal(alpha, 0, `${cfg.name}: 2D canvas is transparent in the hole`);
        await p.waitForTimeout(500);
        const shot = (await p.screenshot({ clip: { x: geo.r.x, y: geo.r.y, width: geo.r.w, height: geo.r.h } })).toString("base64");
        const px = await p.evaluate(async (b64) => { const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode(); const c = document.createElement("canvas"); c.width = img.width; c.height = img.height; const x = c.getContext("2d"); x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, c.width, c.height).data; let bright = 0, blue = 0, n = d.length / 4; for (let i = 0; i < d.length; i += 4) { if (d[i] > 150 && d[i + 1] > 150 && d[i + 2] > 150) bright++; if (d[i + 2] > 150 && d[i] < 120) blue++; } return { bright: bright / n, blue: blue / n }; }, shot);
        assert.ok(px.bright > 0.05 && px.bright < 0.98, `${cfg.name}: white-shell ground visible in the hole ${JSON.stringify(px)}`);
        assert.ok(px.blue > 0.001, `${cfg.name}: box visible ${JSON.stringify(px)}`);
        const f1 = (await st(p)).frames; await p.waitForTimeout(700); assert.ok((await st(p)).frames > f1, `${cfg.name}: frames keep coming`);
        assert.equal(await saveState(p), save0, `${cfg.name}: HubSave and checkpoint unchanged by 3D`);
        await p.screenshot({ path: `/tmp/view3d-${cfg.touch ? "m" : "d"}.png` });
        // choice survives a reload
        await open(p, "?view3d=probe"); await p.waitForFunction(() => document.getElementById("wl-gl"), null, { timeout: 30000 });
        assert.equal((await st(p)).mode, "3d", `${cfg.name}: 3D resumes after a reload`);
        await press(p, "#wl-view3d-toggle button[data-mode=\"2d\"]"); await p.waitForTimeout(300);
        s = await st(p); assert.deepEqual([s.mode, s.gl, s.pref], ["2d", null, "2d"], `${cfg.name}: back to 2D removes the GL canvas`);
        assert.equal(await saveState(p), save0, `${cfg.name}: save unchanged after toggling`);
        assert.deepEqual(errors, [], `${cfg.name}: no page errors`);
        await ctx.close();
      }
      // B. WebGL unavailable → automatic 2D
      {
        const { ctx, p, errors } = await mk(() => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (k, ...a) { return /webgl/.test(String(k)) ? null : g.call(this, k, ...a); }; });
        await seed(p, true);
        await p.evaluate(() => localStorage.setItem("estg.view3d", "3d"));
        const save0 = await saveState(p);
        await open(p, "?view3d=probe");
        await p.waitForFunction(() => document.getElementById("wl-view3d-toggle").dataset.fallback, null, { timeout: 15000 });
        let s = await st(p);
        assert.deepEqual([s.mode, s.fallback, s.gl, s.toast, s.sess], ["2d", "unavailable", null, "unavailable", "unavailable"], `${cfg.name}: WebGL unavailable → 2D + toast ${JSON.stringify(s)}`);
        assert.equal(await p.locator("#wl-view3d-toast").textContent(), "3D を開けないため 2D 表示に戻しました");
        await open(p, "?view3d=probe"); s = await st(p);
        assert.deepEqual([s.mode, s.fallback, s.gl], ["2d", "unavailable", null], `${cfg.name}: no retry in the same session`);
        assert.equal(await saveState(p), save0, `${cfg.name}: fallback leaves the save alone`);
        assert.deepEqual(errors, [], `${cfg.name}: no page errors (fallback)`);
        await ctx.close();
      }
      // C. slow frames → quality tiers, then 2D
      {
        const { ctx, p } = await mk(() => { window.__estgView3dTest = { allowSoftware: true, fakeFrameMs: 50 }; });
        await seed(p, true);
        await open(p, "?view3d=probe");
        await press(p, "#wl-view3d-toggle button[data-mode=\"3d\"]");
        // The lower DPR applies at once on a still screen (no 2D redraw needed): backing store = CSS size × min(dpr, 1.5).
        await p.waitForFunction(() => { const g = document.getElementById("wl-gl"); return g && g.dataset.dprCap === "1.5"; }, null, { timeout: 30000 });
        const back = await p.evaluate(() => { const g = document.getElementById("wl-gl"); return { w: g.width, css: parseFloat(g.style.width), dpr: window.devicePixelRatio }; });
        assert.equal(back.w, Math.max(1, Math.round(back.css * Math.max(0.5, Math.min(back.dpr, 1.5)))), `${cfg.name}: DPR 1.5 applied at once ${JSON.stringify(back)}`);
        await p.waitForFunction(() => document.getElementById("wl-view3d-toggle").dataset.fallback === "slow", null, { timeout: 90000 });
        const s = await st(p); assert.deepEqual([s.mode, s.gl, s.toast], ["2d", null, "slow"], `${cfg.name}: slow → 2D ${JSON.stringify(s)}`);
        await ctx.close();
      }
      results.push({ config: cfg.name, status: "PASS" });
    }
  } finally { await b.close(); server.close(); }
  console.log(JSON.stringify(results, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
