/**
 * 3D sortie map (docs/3D_SORTIE_MAP_V0.md PR-2a, 神宮決定 2026-11-28): 2D stays the default; 「2D｜3D」 drawn in the
 * canvas on the map; 3D shows a WebGL view under the map with the labels written on top; taps in 3D go to the
 * ground point under the finger; the choice survives a reload (resumed sortie) and never touches the save;
 * back to 2D removes the WebGL canvas. Software WebGL (SwiftShader). Needs built trade (VITE_BASE=/-explore-sort-trade-game/).
 */
const assert = require("node:assert/strict"), fs = require("node:fs"), http = require("node:http"), path = require("node:path");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const root = path.resolve(__dirname, ".."), prefix = "/-explore-sort-trade-game/";
const TYPES = { ".js": "text/javascript", ".css": "text/css", ".webp": "image/webp", ".mp3": "audio/mpeg", ".json": "application/json" };
const HUB = "wreckline.hubSave.v3";
const SHOTS = path.join(root, "verify-3d-shots");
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
  fs.mkdirSync(SHOTS, { recursive: true });
  const results = [];
  try {
    for (const cfg of CONFIGS) {
      const ctx = await b.newContext({ viewport: cfg.viewport, deviceScaleFactor: cfg.dpr, isMobile: cfg.touch, hasTouch: cfg.touch });
      await ctx.addInitScript(() => {
        const n = localStorage, ss = sessionStorage;
        window.__native = () => n;
        window.__pending = () => Object.keys(ss).some((k) => k.startsWith("wreckline.playLog.pending"));
        window.__estgView3dTest = { allowSoftware: true };
      });
      const p = await ctx.newPage();
      const errors = [];
      p.on("pageerror", (e) => errors.push(String(e)));
      p.on("dialog", (d) => d.accept());
      const settle = () => p.waitForFunction(() => !document.getElementById("play-log-blocker") && !window.__pending(), null, { timeout: 20000 });
      const ready = async () => { await p.waitForFunction(() => !!window.__wlCanvas, null, { timeout: 15000 }); await settle(); await p.waitForTimeout(50); };
      const k = () => p.evaluate(() => { const c = document.getElementById("wl-canvas").getBoundingClientRect(); return { l: c.left, t: c.top, k: c.width / window.__wlCanvas.size().width }; });
      const toClient = async (pt) => { const c = await k(); return { x: c.l + pt.x * c.k, y: c.t + pt.y * c.k }; };
      const region = (id) => p.evaluate((id) => {
        const r = window.__wlCanvas.regions().find((x) => x.id === id);
        if (!r) return null;
        const c = document.getElementById("wl-canvas").getBoundingClientRect(), kk = c.width / window.__wlCanvas.size().width;
        return { ...r, cx: c.left + (r.x + r.w / 2) * kk, cy: c.top + (r.y + r.h / 2) * kk, top: c.top + r.y * kk, bottom: c.top + (r.y + r.h) * kk };
      }, id);
      const tapAt = async (x, y) => { if (cfg.touch) await p.touchscreen.tap(x, y); else await p.mouse.click(x, y); await p.waitForTimeout(60); };
      const tap = async (id) => { const r = await region(id); assert.ok(r && r.visible, `${cfg.name}: ${id} visible`); await tapAt(r.cx, r.cy); };
      const reveal = async (id) => {
        for (let i = 0; i < 60; i++) {
          const r = await region(id);
          if (r && r.visible && r.h >= 43 && r.top >= 0 && r.bottom <= cfg.viewport.height) return r;
          await p.mouse.move(cfg.viewport.width / 2, cfg.viewport.height / 2);
          const dist = r ? r.cy - cfg.viewport.height / 2 : 400;
          await p.mouse.wheel(0, Math.sign(dist || 1) * Math.min(600, Math.abs(dist) * 0.8 + 40));
          await p.waitForTimeout(40);
        }
        throw new Error(`${cfg.name}: cannot reveal ${id}`);
      };
      const nav = async (...ids) => {
        for (let i = 0; i < 8 && (await region("dock:nav:back")); i++) { if (await region("dock:nav:home")) await tap("dock:nav:home"); else await tap("dock:nav:back"); }
        for (const id of ids) { await reveal(`dock:nav:${id}`); await tap(`dock:nav:${id}`); }
      };
      const ex = () => p.evaluate(() => window.__wlCanvas.explore());
      const v3 = () => p.evaluate(() => window.__wlCanvas.view3d());
      const gl = () => p.evaluate(() => { const g = document.getElementById("wl-gl"); if (!g) return null; const r = g.getBoundingClientRect(); return { kind: g.dataset.gl, screen: g.dataset.screen, frames: +g.dataset.frames || 0, x: r.left, y: r.top, w: r.width, h: r.height }; });
      const hub = () => p.evaluate((h) => window.__native().getItem(h), HUB);
      const controls = () => p.evaluate(() => [...document.querySelectorAll("button,input,select,textarea,a[href],[role=dialog],details,canvas")].filter((el) => {
        const cs = getComputedStyle(el), r = el.getBoundingClientRect();
        return !el.hidden && cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0 && r.height > 0;
      }).map((el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "")));
      const mapShot = async (name) => { const e = await ex(), a = await toClient({ x: e.map.x, y: e.map.y }), z = await toClient({ x: e.map.x + e.map.w, y: e.map.y + e.map.h }); const file = path.join(SHOTS, `${cfg.name}-${name}.png`); await p.screenshot({ path: file, clip: { x: a.x, y: a.y, width: z.x - a.x, height: z.y - a.y } }); return file; };
      // Map pixels: share of light ground and of the leader / wingman blue (read back from a screenshot through a 2D canvas).
      const pixels = async (file) => p.evaluate(async (b64) => {
        const img = new Image(); img.src = "data:image/png;base64," + b64; await img.decode();
        const c = document.createElement("canvas"); c.width = img.width; c.height = img.height; const x = c.getContext("2d"); x.drawImage(img, 0, 0);
        const d = x.getImageData(0, 0, c.width, c.height).data; let light = 0, blue = 0; const n = d.length / 4;
        for (let i = 0; i < d.length; i += 4) { const r = d[i], g = d[i + 1], bl = d[i + 2]; if (r + g + bl > 540) light++; if (bl > r + 60 && bl > 150) blue++; }
        const s = document.createElement("canvas"); s.width = 64; s.height = 36; const sx = s.getContext("2d"); sx.drawImage(img, 0, 0, 64, 36);
        const small = Array.from(sx.getImageData(0, 0, 64, 36).data.filter((_, i) => i % 4 !== 3));
        return { light: light / n, blue: blue / n, small };
      }, fs.readFileSync(file).toString("base64"));

      // To a sortie with the debug seed (localhost = debug mode), as verify-canvas-explore does.
      await p.goto(local + "canvas/");
      await ready();
      if (await region("start:go")) {
        if (await p.evaluate(() => !document.getElementById("wl-canvas-name").hidden)) await p.locator("#wl-canvas-name").fill("検証");
        await tap("start:go"); await settle();
      }
      await reveal("dock:debug:open"); await tap("dock:debug:open");
      await p.click("#wl-debug-seed"); await settle(); await p.click("#wl-debug-close"); await settle();
      await nav("I"); await reveal("dock:sortie:explore"); await tap("dock:sortie:explore"); await settle();
      for (let i = 0; i < 60; i++) { const r = await region("explore:start"); if (r && r.visible && r.top >= 0 && r.bottom <= cfg.viewport.height) break; await p.mouse.move(cfg.viewport.width / 2, cfg.viewport.height / 2); await p.mouse.wheel(0, r && r.cy < cfg.viewport.height / 2 ? -200 : 200); await p.waitForTimeout(40); }
      assert.deepEqual(await controls(), ["canvas#wl-canvas"], `${cfg.name}: briefing has only the canvas`);
      await tap("explore:start"); await settle();
      assert.equal((await ex()).phase, "sortie", `${cfg.name}: sortie`);
      await p.waitForTimeout(400);

      // Default 2D: toggle on the map, no WebGL, only the 2D canvas.
      let v = await v3();
      assert.equal(v.mode, "2d", `${cfg.name}: default 2D`);
      assert.ok(v.toggle, `${cfg.name}: toggle shown on the sortie map (onboarding finished)`);
      assert.equal(await gl(), null, `${cfg.name}: no WebGL in 2D`);
      assert.deepEqual(await controls(), ["canvas#wl-canvas"], `${cfg.name}: 2D sortie has only the canvas`);
      const e0 = await ex();
      assert.ok(v.toggle.x >= e0.map.x && v.toggle.y >= e0.map.y && v.toggle.x + v.toggle.w <= e0.map.x + e0.map.w, `${cfg.name}: toggle inside the map`);
      const audioR = await region("audio:toggle");
      if (audioR) { const a = await toClient({ x: v.toggle.x, y: v.toggle.y }); assert.ok(a.y >= audioR.bottom - 0.5, `${cfg.name}: toggle clear of 「♪」`); }
      const p2d = await pixels(await mapShot("2d"));
      const hubBefore = await hub();

      // → 3D.
      const t3 = await toClient({ x: v.toggle.x + v.toggle.w * 0.75, y: v.toggle.y + v.toggle.h / 2 });
      await tapAt(t3.x, t3.y);
      await p.waitForFunction(() => { const g = document.getElementById("wl-gl"); return g && +g.dataset.frames > 8 && window.__wlCanvas.view3d().active === "map"; }, null, { timeout: 30000 });
      await p.waitForTimeout(500);
      v = await v3();
      assert.equal(v.mode, "3d"); assert.ok(v.labels > 0, `${cfg.name}: labels written over the 3D map (${v.labels})`);
      const g = await gl(), e1 = await ex(), m0 = await toClient({ x: e1.map.x, y: e1.map.y }), m1 = await toClient({ x: e1.map.x + e1.map.w, y: e1.map.y + e1.map.h });
      assert.equal(g.screen, "map");
      assert.ok(Math.abs(g.x - m0.x) < 1.5 && Math.abs(g.y - m0.y) < 1.5 && Math.abs(g.w - (m1.x - m0.x)) < 1.5 && Math.abs(g.h - (m1.y - m0.y)) < 1.5, `${cfg.name}: WebGL under the map ${JSON.stringify([g, m0, m1])}`);
      assert.equal(e1.phase, "sortie");
      const p3d = await pixels(await mapShot("3d"));
      assert.ok(p3d.light > 0.03, `${cfg.name}: white shell ground visible ${p3d.light}`);
      assert.ok(p3d.blue > 0.0003, `${cfg.name}: blue squad visible ${p3d.blue}`);
      const diff = p3d.small.reduce((a, x, i) => a + Math.abs(x - p2d.small[i]), 0) / p3d.small.length;
      assert.ok(diff > 8, `${cfg.name}: the map picture changed (mean diff ${diff.toFixed(1)})`);
      // Taps in 3D: the move point is the ground point under the finger.
      let moved = null;
      for (const [fx, fy] of [[0.5, 0.3], [0.3, 0.35], [0.7, 0.4], [0.5, 0.7]]) {
        const pt = { x: e1.map.x + e1.map.w * fx, y: e1.map.y + e1.map.h * fy }, c = await toClient(pt);
        await tapAt(c.x, c.y);
        const cm = (await ex()).clickMove;
        if (cm) { moved = { pt, cm }; break; }
      }
      assert.ok(moved, `${cfg.name}: a 3D tap set a move point`);
      const back = await p.evaluate(([x, y]) => window.__wlCanvas.exploreToCanvas(x, y), [moved.cm.x, moved.cm.y]);
      // exploreToCanvas uses the camera now; the leader may have moved a little since the tap.
      assert.ok(Math.hypot(back.x - moved.pt.x, back.y - moved.pt.y) < 30, `${cfg.name}: 3D tap → ground point ${JSON.stringify([moved, back])}`);
      assert.equal(await p.evaluate(() => localStorage.getItem("estg.view3d")), "3d");
      assert.equal(await hub(), hubBefore, `${cfg.name}: toggling never writes the save`);
      assert.ok(!(await hub()).includes("view3d"), `${cfg.name}: no 3D key in the save`);

      // Reload: the sortie resumes from its checkpoint, still in 3D.
      await p.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        delete document.visibilityState;
      });
      await settle();
      await p.reload();
      try { await ready(); } catch (err) { console.error("RELOAD_STATE", JSON.stringify(await p.evaluate(() => ({ url: location.href, canvas: !!window.__wlCanvas, blocker: (document.getElementById("play-log-blocker") || {}).textContent || null, pending: window.__pending && window.__pending() })))); throw err; }
      if (await region("start:go")) { await tap("start:go"); await settle(); }
      await p.waitForFunction(() => window.__wlCanvas.explore() && window.__wlCanvas.explore().phase === "sortie", null, { timeout: 20000 });
      await p.waitForFunction(() => window.__wlCanvas.view3d().active === "map", null, { timeout: 30000 });
      if ((await ex()).paused) { const e2 = await ex(), c = await toClient({ x: e2.map.x + e2.map.w / 2, y: e2.map.y + e2.map.h / 2 }); await tapAt(c.x, c.y); } // resumed paused: one tap resumes
      assert.equal((await ex()).paused, false);
      await mapShot("3d-resumed");
      // → 2D: WebGL canvas removed, the canvas is the only control again.
      v = await v3();
      const t2 = await toClient({ x: v.toggle.x + v.toggle.w * 0.25, y: v.toggle.y + v.toggle.h / 2 });
      await tapAt(t2.x, t2.y);
      await p.waitForFunction(() => !document.getElementById("wl-gl"), null, { timeout: 10000 });
      assert.equal((await v3()).mode, "2d");
      assert.deepEqual(await controls(), ["canvas#wl-canvas"], `${cfg.name}: back to 2D`);
      assert.deepEqual(errors, [], `${cfg.name}: page errors`);
      results.push({ config: cfg.name, status: "PASS", diff: +diff.toFixed(1), light3d: +p3d.light.toFixed(3), labels: v.labels });
      await ctx.close();
    }
  } finally { await b.close(); server.close(); }
  console.log(JSON.stringify(results, null, 2));
})().catch((e) => { console.error(e); process.exit(1); });
