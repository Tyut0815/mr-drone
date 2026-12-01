// シナリオ定義。各シナリオは (ctx) => result を返す async 関数。
//   ctx = { browser, baseUrl, injectPath, shotDir, frames, minFrames, capMs, track, key }
//   result = { ok, failures: [string], errors: {console, pageErrors, frameErr, blocked, counts}, metrics: {...}, notes: [string], shots: {name: path}, data?: {...} }
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { newQaPage } from './browser.mjs';

const MODES = {
  mr: { world: 0, label: 'MR' },
  nature: { world: 1, label: '自然VR' },
  exam: { world: 2, label: '試験場VR' },
  mrexam: { world: 3, label: 'MR試験' },
};

const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p / 100 * s.length) - 1)]; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const round = (v, d = 3) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const firstLine = (e) => String(e && e.message || e).split('\n')[0];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFrames(page, n, timeout = 120000) {
  const f0 = await page.evaluate(() => window.__qaPerf.frames);
  await page.waitForFunction((t) => window.__qaPerf.frames >= t, f0 + n, { polling: 50, timeout });
}

async function openPage(ctx, query) {
  const q = await newQaPage(ctx.browser, ctx.injectPath, ctx.track);
  await q.page.goto(`${ctx.baseUrl}/index.html${query ? '?' + query : ''}`, { waitUntil: 'load' });
  await q.page.waitForFunction(() => !!document.querySelector('#modeGrid .mode'), null, { timeout: 30000 });
  return q;
}
async function openApp(ctx) {
  const q = await openPage(ctx, 'debug');
  await q.page.waitForFunction(() => !!window.__drone, null, { timeout: 30000 });
  return q;
}

/** 開始画面の本物のボタンで開始: プレイ方法のカード → 説明画面の開始ボタン */
async function startViaUi(page, mode) {
  await page.click(`#modeGrid .mode[data-mode="${mode}"]`);
  await page.waitForSelector('#btn:not([disabled])', { timeout: 10000 });
  await page.click('#btn');
}

async function waitReady(page, worldId, timeout = 60000) {
  await page.waitForFunction((w) => { const d = window.__drone; return d && d.renderer.xr.isPresenting && d.world.id === w && d.fade.phase === 0 && d.placed; }, worldId, { polling: 100, timeout });
}

async function collectErrors(q) {
  const frameErr = await q.page.evaluate(() => (window.__drone ? { n: window.__drone.frameErr.n, last: window.__drone.frameErr.last } : null)).catch(() => null);
  return { console: q.log.errors.slice(0, 20), pageErrors: q.log.pageErrors.slice(0, 20), frameErr, blocked: q.log.blocked.slice(0, 20), warnings: q.log.warnings.slice(0, 10), counts: { ...q.log.counts } };
}

function judge(res, e, { allowBlocked = false } = {}) {
  if (e.counts.errors) res.failures.push(`console.error ${e.counts.errors}件: ${e.console[0]}`);
  if (e.counts.pageErrors) res.failures.push(`pageerror ${e.counts.pageErrors}件: ${e.pageErrors[0].split('\n')[0]}`);
  if (e.frameErr && e.frameErr.n > 0) res.failures.push(`frameErr ${e.frameErr.n}回: ${e.frameErr.last}`);
  if (!allowBlocked && e.counts.blocked) res.failures.push(`外部通信の試行 ${e.counts.blocked}件: ${e.blocked[0]}`);
}

const newResult = () => ({ ok: true, failures: [], errors: null, metrics: {}, notes: [], shots: {} });
const finish = (res) => { res.ok = res.failures.length === 0; return res; };

/**
 * ページを開いて body(q) を走らせる。body が途中で例外を投げても、そこまでのページのエラーは必ず集めて判定し、コンテキストも必ず閉じる
 * (以前は例外時にエラーが捨てられ、タイムアウト時はコンテキストが閉じられずに残っていた)。
 */
async function withPage(ctx, res, open, body, judgeOpt) {
  let q = null;
  try {
    q = await open(ctx);
    await body(q);
  } catch (e) {
    res.failures.push(`例外: ${firstLine(e)}`);
  } finally {
    if (q) {
      const e = await collectErrors(q);
      if (!res.errors) res.errors = e; else { for (const k of ['console', 'pageErrors', 'blocked', 'warnings']) res.errors[k].push(...e[k]); for (const k of Object.keys(e.counts)) res.errors.counts[k] += e.counts[k]; }
      judge(res, e, judgeOpt);
      await q.close();
    }
  }
  return finish(res);
}

/** XRフレームの外での描画・シミュレーション (二重ループ) の判定。xr-inject の __qaLoop を読む */
async function loopCheck(page, res, where) {
  const L = await page.evaluate(() => { const l = window.__qaLoop; return { xr: l.xrFrames, renderIn: l.renderIn, renderOut: l.renderOut, simOut: l.simOut, simOutDt: l.simOutDt, patched: l.patched }; });
  res.metrics.loopXrFrames = L.xr; res.metrics.renderOutsideXr = L.renderOut; res.metrics.simOutsideXr = L.simOut;
  if (!L.patched) { res.failures.push(`${where}: renderer.render を計測できない (__drone.renderer が無い)`); return L; }
  if (L.xr < 10) res.failures.push(`${where}: XRフレームが少なすぎて二重ループを判定できない (${L.xr})`);
  if (!(L.renderIn > 0)) res.failures.push(`${where}: XRフレーム内の描画が 0 回`);
  if (L.renderOut > 0) res.failures.push(`${where}: XR表示中に XRフレームの外で描画 ${L.renderOut}回 / XRフレーム ${L.xr} (アプリのフレーム処理が別の rAF 列からも動いている = 二重ループ)`);
  if (L.simOut > 0) res.failures.push(`${where}: XRフレームの合間にシミュレーションが進んだ ${L.simOut}回 (計 ${L.simOutDt.toFixed(3)}s / XRフレーム ${L.xr})`);
  return L;
}

// ---------------------------------------------------------------- 地面が見えるか (描く順の監査 + 地面を消した時の画素の変化)
/** 視点の真下にある大きな不透明メッシュ = 地面。それと「全面を覆う背景」(BackSide または半径 1km 以上) の描く順を three と同じ規則 (groupOrder → renderOrder) で比べる */
async function groundAudit(page) {
  return page.evaluate(() => {
    const d = window.__drone, T = d.THREE, r = d.renderer;
    const cam = r.xr.isPresenting ? r.xr.getCamera() : d.camera;
    cam.updateMatrixWorld(true);
    const eye = new T.Vector3().setFromMatrixPosition(cam.matrixWorld);
    const list = [];
    const walk = (o, g) => {
      if (!o.visible) return;
      if (o.isGroup) g = o.renderOrder;
      if ((o.isMesh) && o.layers.test(cam.layers)) list.push({ o, g });
      for (const c of o.children) walk(c, g);
    };
    d.scene.updateMatrixWorld(true);
    walk(d.scene, 0);
    const matOf = (o) => (Array.isArray(o.material) ? o.material[0] : o.material);
    const radius = (o) => { const g = o.geometry; if (!g) return 0; if (!g.boundingSphere) g.computeBoundingSphere(); const s = new T.Vector3(); o.matrixWorld.decompose(new T.Vector3(), new T.Quaternion(), s); return (g.boundingSphere ? g.boundingSphere.radius : 0) * Math.max(s.x, s.y, s.z); };
    const rc = new T.Raycaster(eye, new T.Vector3(0, -1, 0), 0, 1e5);
    let ground = null, best = Infinity;
    for (const it of list) {
      const m = matOf(it.o);
      if (!m || m.transparent || it.o.isInstancedMesh || it.o.isSkinnedMesh || m.side === T.BackSide) continue;
      if (radius(it.o) < 50) continue;
      const hits = []; try { it.o.raycast(rc, hits); } catch (e) { continue; }
      for (const h of hits) if (h.distance < best) { best = h.distance; ground = it; }
    }
    if (!ground) return { found: false, eyeY: eye.y, n: list.length };
    const gm = matOf(ground.o), key = (it) => [it.g, it.o.renderOrder];
    const cmp = (a, b) => (a[0] - b[0]) || (a[1] - b[1]);
    const bgs = [], violators = [], ties = [];
    for (const it of list) {
      if (it === ground) continue;
      const m = matOf(it.o);
      if (!m || m.transparent || m.depthTest === false) continue;   // 透明のパスは不透明の後に描く / 深度テスト無しは HUD 類
      const big = m.side === T.BackSide || radius(it.o) >= 1000;
      if (!big) continue;
      const info = { name: it.o.name || it.o.type, order: key(it) };
      bgs.push(info);
      if (gm.depthWrite === false) { const c = cmp(key(it), key(ground)); if (c > 0) violators.push(info); else if (c === 0) ties.push(info); }
    }
    ground.o.userData.__qaGround = true;
    return { found: true, name: ground.o.name || ground.o.type, uuid: ground.o.uuid, dist: +best.toFixed(2), depthWrite: gm.depthWrite, order: key(ground), bgs, violators, ties };
  });
}
/** 下側 (地面が写るはずの所) の画素のうち、2枚で違う割合 */
function lowerDiffPct(fa, fb, from = 0.55) {
  const A = PNG.sync.read(fs.readFileSync(fa)), B = PNG.sync.read(fs.readFileSync(fb));
  if (A.width !== B.width || A.height !== B.height) return null;
  const y0 = Math.floor(A.height * from), h = A.height - y0, w = A.width, n = w * h * 4;
  const a = A.data.subarray(y0 * w * 4, y0 * w * 4 + n), b = B.data.subarray(y0 * w * 4, y0 * w * 4 + n);
  const diff = pixelmatch(a, b, null, w, h, { threshold: 0.1 });
  return Math.round(diff / (w * h) * 10000) / 100;
}

// ---------------------------------------------------------------- boot
async function boot(ctx) {
  const res = newResult();
  return withPage(ctx, res, openApp, async (q) => {
    const info = await q.page.evaluate(() => ({
      drone: !!window.__drone, ver: document.getElementById('ver').textContent, xr: !!navigator.xr,
      supported: null, cards: Array.from(document.querySelectorAll('#modeGrid .mode')).filter((c) => !c.hidden).map((c) => c.dataset.mode),
      three: window.__drone && window.__drone.THREE && window.__drone.THREE.REVISION,
    }));
    info.supported = await q.page.evaluate(() => navigator.xr.isSessionSupported('immersive-ar'));
    res.metrics = { version: info.ver, three: info.three, cards: info.cards.join(','), xrSupported: info.supported };
    if (!info.drone) res.failures.push('window.__drone がない (?debug)');
    if (!info.ver) res.failures.push('バージョン表示が空');
    if (!info.supported) res.failures.push('エミュレートした immersive-ar が使えない (iwer の注入に失敗)');
    for (const m of Object.keys(MODES)) if (!info.cards.includes(m)) res.failures.push(`開始画面に ${m} のカードがない`);
    await sleep(1500);
  });
}

// ---------------------------------------------------------------- 各ソロモード: 性能 + 二重ループ + 写真素材 + 地面 + スクリーンショット
function modeScenario(mode) {
  return async function run(ctx) {
    const res = newResult();
    const { world } = MODES[mode];
    return withPage(ctx, res, openApp, async (q) => {
      const { page } = q;
      if (mode === 'nature') await page.evaluate(() => { try { window.__drone.natSetSeed(12345); } catch (e) { /* v1.3 以前 */ } });
      await startViaUi(page, mode);
      await waitReady(page, world).catch((e) => { throw new Error(`ワールド ${world} に入れない: ${firstLine(e)}`); });
      const sess = await page.evaluate(() => ({ mode: window.__qaSessionMode, opt: window.__qaSessionInit && window.__qaSessionInit.optionalFeatures }));
      res.notes.push(`セッション ${sess.mode} / optional=${(sess.opt || []).join(',')}`);

      // 写真素材 (自然のみ。v1.3 には vrPhotoLine が無い)
      if (mode === 'nature') {
        const hasLine = await page.evaluate(() => typeof window.__drone.vrPhotoLine === 'function');
        if (hasLine) {
          const ok = await page.waitForFunction(() => { const l = window.__drone.vrPhotoLine(); return l && !/…|✗|×/.test(l); }, null, { polling: 200, timeout: 45000 }).then(() => true, () => false);
          const line = await page.evaluate(() => window.__drone.vrPhotoLine());
          res.metrics.photoLine = line;
          if (!ok) res.failures.push(`写真素材が揃わない: ${line}`);
        } else { res.metrics.photoLine = 'n/a (vrPhotoLine なし)'; res.notes.push('vrPhotoLine が公開されていない版'); }
      }

      // ウォームアップ (シェーダーコンパイル等) → 計測
      await waitFrames(page, 30);
      const mem0 = await page.evaluate(() => (performance.memory ? performance.memory.usedJSHeapSize : null));
      // 計測は ctx.frames フレーム、ただし ctx.capMs を超えたらそこで打ち切る (重いシーンで全体が長引かないように)。最低 ctx.minFrames は必要
      await page.evaluate(() => { const p = window.__qaPerf; p.times.length = 0; p.sync.length = 0; p.intervals.length = 0; p.calls.length = 0; p.tris.length = 0; p.on = true; window.__qaLoopReset(); });
      const t0 = Date.now();
      await page.waitForFunction(([n, cap, t]) => window.__qaPerf.times.length >= n || performance.now() - t > cap, [ctx.frames, ctx.capMs, await page.evaluate(() => performance.now())], { polling: 100, timeout: ctx.capMs + 60000 });
      const wall = (Date.now() - t0) / 1000;
      const data = await page.evaluate(() => { const p = window.__qaPerf; p.on = false; return { times: p.times.slice(), sync: p.sync.slice(), intervals: p.intervals.slice(), calls: p.calls.slice(), tris: p.tris.slice() }; });
      await loopCheck(page, res, '計測中');
      const r = await page.evaluate(() => { const i = window.__drone.renderer.info; return { geometries: i.memory.geometries, textures: i.memory.textures, programs: i.programs ? i.programs.length : null, heap: performance.memory ? performance.memory.usedJSHeapSize : null, world: window.__drone.world.id, vr: !!window.__drone.world.vr && !window.__drone.world.mrx }; });
      Object.assign(res.metrics, {
        frames: data.times.length, fps: round(data.times.length / wall, 1),
        frameMsMedian: round(median(data.times)), frameMsP95: round(pct(data.times, 95)), frameMsMean: round(mean(data.times)),
        syncMsMedian: round(median(data.sync)), syncMsP95: round(pct(data.sync, 95)), intervalMsMedian: round(median(data.intervals)),
        drawCalls: median(data.calls), triangles: median(data.tris), geometries: r.geometries, textures: r.textures, programs: r.programs,
        heapMB: r.heap == null ? null : round(r.heap / 1048576, 1), heapGrowthMB: r.heap == null || mem0 == null ? null : round((r.heap - mem0) / 1048576, 1),
      });
      if (data.times.length < ctx.minFrames) res.failures.push(`計測できたフレームが少ない: ${data.times.length} (最低 ${ctx.minFrames})`);
      if (data.times.length < ctx.frames) res.notes.push(`計測は ${wall.toFixed(0)}s で打ち切り: ${data.times.length}/${ctx.frames} フレーム`);
      if (!(res.metrics.drawCalls > 0)) res.failures.push('描画呼び出しが 0 (何も描かれていない)');

      // スクリーンショット: 状態を固定 (シミュレーション停止) して2枚。1枚目と2枚目の差 = そのバージョン自身のノイズ
      const st = await page.evaluate(() => { const d = window.__drone; d.dbg.freeze = true; return { y: +d.pos.y.toFixed(2), state: d.sim.state, mode: d.sim.mode, hasCtl: d.input.hasController, cam: d.world.cam }; });
      res.notes.push(`撮影時の状態: ${JSON.stringify(st)}`);
      await waitFrames(page, 6);
      fs.mkdirSync(ctx.shotDir, { recursive: true });
      const shot = async (suffix) => { const f = path.join(ctx.shotDir, `${mode}${suffix}.png`); await page.screenshot({ path: f, animations: 'disabled' }); return f; };
      res.shots[mode] = await shot('');
      await waitFrames(page, 10);
      res.shots[mode + '#noise'] = await shot('_b');

      // 地面: VR ワールドだけ (MR試験はパススルーなので除く)。(1) 描く順の監査 (2) 地面を一時的に消して、下側の画素が変わるか (変わらない = 地面が見えていない)
      if (r.vr) {
        const g = await groundAudit(page);
        res.metrics.ground = g.found ? `${g.name} depthWrite=${g.depthWrite} order=${g.order.join('/')}` : 'なし';
        if (!g.found) res.failures.push(`地面 (視点の真下の大きな不透明メッシュ) が見つからない (eyeY=${g.eyeY && g.eyeY.toFixed(2)})`);
        else {
          res.notes.push(`地面: ${g.name} (真下 ${g.dist}m, depthWrite=${g.depthWrite}, 描く順 ${g.order.join('/')}) / 全面の背景: ${g.bgs.map((b) => `${b.name}(${b.order.join('/')})`).join(', ') || 'なし'}`);
          if (g.violators.length) res.failures.push(`描く順: 地面 ${g.name} (depthWrite=false, 順 ${g.order.join('/')}) より後に全面の背景 ${g.violators.map((b) => `${b.name}(${b.order.join('/')})`).join(', ')} を描く → 地面が塗りつぶされる`);
          if (g.ties.length) res.notes.push(`注意: 地面と同じ描く順の背景 ${g.ties.map((b) => b.name).join(', ')} (順序は material.id 次第)`);
          await page.evaluate((u) => { const o = window.__drone.scene.getObjectByProperty('uuid', u); o.userData.__qaMask = o.layers.mask; o.layers.mask = 0; }, g.uuid);
          await waitFrames(page, 6);
          const fOff = await shot('_noground');
          const still = await page.evaluate((u) => { const o = window.__drone.scene.getObjectByProperty('uuid', u); const m = o.layers.mask; o.layers.mask = o.userData.__qaMask; return m === 0; }, g.uuid);
          const dOn = lowerDiffPct(res.shots[mode], fOff), noise = lowerDiffPct(res.shots[mode], res.shots[mode + '#noise']);
          res.metrics.groundPixelPct = dOn; res.metrics.groundNoisePct = noise;
          res.notes.push(`地面を消した時の下側45%の画素の変化 ${dOn}% (ノイズ ${noise}%)`);
          if (!still) res.notes.push('注意: 地面の layers をアプリが書き戻した (画素の判定は参考)');
          else if (dOn != null && dOn < Math.max(1, 3 * (noise || 0))) res.failures.push(`地面が見えていない: 地面を消しても画面下側が ${dOn}% しか変わらない (ノイズ ${noise}%)`);
        }
      }
    });
  };
}

// ---------------------------------------------------------------- コントローラー入力
async function input(ctx) {
  const res = newResult();
  return withPage(ctx, res, openApp, async (q) => {
    const { page } = q;
    await startViaUi(page, 'mr');
    await waitReady(page, 0);
    await waitFrames(page, 20);
    await page.evaluate(() => window.__qaLoopReset());
    const st = () => page.evaluate(() => { const d = window.__drone; return { x: d.pos.x, y: d.pos.y, z: d.pos.z, yaw: d.sim.yaw, state: d.sim.state, mode: d.sim.mode, hud: d.sim.hudOn, hasCtl: d.input.hasController }; });
    const press = async (hand, id) => { await page.evaluate(([h, i]) => window.__xrdev.controllers[h].updateButtonValue(i, 1), [hand, id]); await waitFrames(page, 4); await page.evaluate(([h, i]) => window.__xrdev.controllers[h].updateButtonValue(i, 0), [hand, id]); await waitFrames(page, 4); };
    const stick = (hand, x, y) => page.evaluate(([h, a, b]) => window.__xrdev.controllers[h].updateAxes('thumbstick', a, b), [hand, x, y]);
    // シミュレーション時間 (sim.t) で秒数を測る: フレームレートに依らず同じ操作量にする
    const simSeconds = async (sec) => { const t0 = await page.evaluate(() => window.__drone.sim.t); await page.waitForFunction(([a, d]) => window.__drone.sim.t >= a + d, [t0, sec], { polling: 50, timeout: 120000 }); };
    const s0 = await st();
    res.notes.push(`初期: state=${s0.state} mode=${s0.mode} hud=${s0.hud} hasController=${s0.hasCtl}`);
    if (!s0.hasCtl) res.failures.push('コントローラーが認識されない (input.hasController=false)');

    // X = HUD 切替
    await press('left', 'x-button');
    const s1 = await st();
    if (s1.hud === s0.hud) res.failures.push('X で HUD が切り替わらない'); else res.notes.push(`X: HUD ${s0.hud} → ${s1.hud}`);

    // B = 離陸
    await press('right', 'b-button');
    const took = await page.waitForFunction((y0) => window.__drone.pos.y > y0 + 0.4, s0.y, { polling: 100, timeout: 90000 }).then(() => true, () => false);
    const s2 = await st();
    if (!took) res.failures.push(`B で離陸しない (y=${s2.y.toFixed(2)} state=${s2.state})`); else res.notes.push(`B: 離陸 y ${s0.y.toFixed(2)} → ${s2.y.toFixed(2)}`);

    // 離陸が終わる (ST_FLYING=2) まで待ってから A / スティック (離陸中はスティックが効かない)
    const flying = await page.waitForFunction(() => window.__drone.sim.state === 2, null, { polling: 100, timeout: 120000 }).then(() => true, () => false);
    if (!flying) res.failures.push('離陸後に飛行状態 (ST_FLYING) にならない');
    // A = 自動 ⇄ 手動
    await press('right', 'a-button');
    const s3 = await st();
    if (s3.mode === s2.mode) res.failures.push('A で自動/手動が切り替わらない'); else res.notes.push(`A: mode ${s2.mode} → ${s3.mode}`);

    // 手動で 右スティック前 → 水平に動く / 左スティック右 → 旋回
    if (s3.mode !== s2.mode) {
      await stick('right', 0, -1);
      await simSeconds(1.0);
      await stick('right', 0, 0);
      const s4 = await st();
      const moved = Math.hypot(s4.x - s3.x, s4.z - s3.z);
      if (moved < 0.15) res.failures.push(`右スティック前進で動かない (移動 ${moved.toFixed(3)}m)`); else res.notes.push(`右スティック前: 水平移動 ${moved.toFixed(2)}m`);
      await stick('left', 1, 0);
      await simSeconds(0.6);
      await stick('left', 0, 0);
      const s5 = await st();
      const dyaw = Math.abs(Math.atan2(Math.sin(s5.yaw - s4.yaw), Math.cos(s5.yaw - s4.yaw)));
      if (dyaw < 0.1) res.failures.push(`左スティック右で旋回しない (Δyaw ${dyaw.toFixed(3)}rad)`); else res.notes.push(`左スティック右: 旋回 ${dyaw.toFixed(2)}rad`);
    }
    // B = 着陸
    await press('right', 'b-button');
    await loopCheck(page, res, '操作中');
  });
}

// ---------------------------------------------------------------- みんなで: 実通信はしない。ソロが通信コードを動かさないことの確認
async function multi(ctx) {
  const res = newResult();
  return withPage(ctx, res, openApp, async (q) => {
    const { page } = q;
    // 1) みんなで の説明画面: ルーム名が空だと開始ボタンは無効
    await page.click('#modeGrid .mode[data-mode="multi"]');
    await page.waitForSelector('#scrDetail:not([hidden])');
    await page.fill('#room', '');
    const dis = await page.evaluate(() => ({ disabled: document.getElementById('btn').disabled, hint: document.getElementById('roomHint').textContent }));
    if (!dis.disabled) res.failures.push('ルーム名が空でも みんなで の開始ボタンが有効');
    res.notes.push(`みんなで(ルーム名なし): 開始ボタン disabled=${dis.disabled} / ${dis.hint}`);
    await page.click('#back');
    // 2) 保存済みルーム名があっても、ソロ(MR)は通信しない
    await page.evaluate(() => { try { localStorage.setItem('mrdrone.room', 'qa-room'); } catch (e) { /* ignore */ } });
    await startViaUi(page, 'mr');
    await waitReady(page, 0);
    await waitFrames(page, 60);
    const net = await page.evaluate(() => { const n = window.__drone.netStatus(); return { on: n.on, room: n.room, status: n.status, scripts: n.scripts, sock: window.__qaNet }; });
    res.metrics = { netOn: net.on, room: net.room || '', scripts: net.scripts.length, websockets: net.sock.ws, rtc: net.sock.rtc, blockedRequests: q.log.counts.blocked };
    if (net.on) res.failures.push('ソロ開始なのに net.on=true');
    if (net.room) res.failures.push(`ソロ開始なのにルーム名が入っている: ${net.room}`);
    if (net.sock.ws || net.sock.rtc) res.failures.push(`ソロ開始で WebSocket/RTC を生成 (ws=${net.sock.ws} rtc=${net.sock.rtc})`);
    if (net.scripts.some((s) => /peerjs/i.test(s))) res.failures.push('ソロ開始で PeerJS を読み込んだ');
  });
}

// ---------------------------------------------------------------- ?diag: 報告カード・報告の形式・パラメータ無しでは何も無いこと
const DG_KEY = 'mrdrone.diag.last';
async function windowListeners(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { result } = await cdp.send('Runtime.evaluate', { expression: 'window' });
    const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
    const m = {}; for (const l of listeners) m[l.type] = (m[l.type] || 0) + 1; return m;
  } finally { await cdp.detach().catch(() => {}); }
}
async function endSession(page) {
  await page.evaluate(() => window.__qaSession.end());
  await page.waitForFunction(() => !document.getElementById('start').classList.contains('hidden'), null, { timeout: 15000 });
}
async function diag(ctx) {
  const res = newResult();
  return withPage(ctx, res, (c) => openPage(c, 'diag'), async (q) => {
    const { page } = q;
    const lDiag = await windowListeners(page);
    const pre = await page.evaluate((k) => ({ drone: !!window.__drone, card: !!document.getElementById('diagCard'), ls: localStorage.getItem(k) }), DG_KEY);
    if (pre.card) res.failures.push('?diag: 初回 (報告なし) なのに診断カードがある');
    // 1) ?diag で MR を 150 XRフレーム → セッション終了 → 報告カード
    await startViaUi(page, 'mr');
    await page.waitForFunction(() => window.__qaSession && window.__qaPerf.frames >= 150, null, { polling: 100, timeout: 60000 });
    await endSession(page);
    const card = await page.waitForSelector('#diagCard textarea', { timeout: 10000 }).then(() => true, () => false);
    if (!card) { res.failures.push('?diag: セッション終了後に診断レポートカード (#diagCard) が出ない'); }
    else {
      const c = await page.evaluate((k) => { const el = document.getElementById('diagCard'); const sp = el.querySelectorAll('span'); return { text: el.querySelector('textarea').value, verdict: sp[0] ? sp[0].textContent : '', ls: localStorage.getItem(k) }; }, DG_KEY);
      const lines = c.text.split('\n');
      const vl = lines.find((l) => l.startsWith('総合判定: '));
      if (!vl) res.failures.push('?diag: 報告に「総合判定: 」の行が無い');
      if (!/^総合判定: /.test(lines[0])) res.notes.push('注意: 1行目が総合判定ではない');
      const i = c.text.lastIndexOf('\n■ JSON\n');
      let j = null;
      if (i < 0) res.failures.push('?diag: 報告の末尾に「■ JSON」の節が無い');
      else { try { j = JSON.parse(c.text.slice(i + 8)); } catch (e) { res.failures.push(`?diag: 末尾の JSON を解析できない: ${firstLine(e)}`); } }
      if (j) {
        if (j.schema !== 2) res.failures.push(`?diag: schema が 2 ではない (${j.schema})`);
        const V = ['良好', '注意', '問題あり', 'データ不足'];
        if (!V.includes(j.verdict)) res.failures.push(`?diag: verdict が想定外: ${j.verdict}`);
        if (vl && !vl.includes(j.verdict)) res.failures.push(`?diag: 総合判定の行 (${vl}) と JSON の verdict (${j.verdict}) が違う`);
        if (c.verdict !== j.verdict) res.failures.push(`?diag: カードの判定表示 (${c.verdict}) と JSON の verdict (${j.verdict}) が違う`);
        for (const k of ['version', 'at', 'total', 'worlds', 'errors', 'env']) if (!(k in j)) res.failures.push(`?diag: JSON に ${k} が無い`);
        if (!(j.total && j.total.frames > 0)) res.failures.push('?diag: 計測フレーム数が 0');
        if (j.errors && j.errors.total) res.failures.push(`?diag: 報告にエラー ${j.errors.total} 件: ${(j.errors.last || []).join(' / ')}`);
        Object.assign(res.metrics, { verdict: j.verdict, frames: j.total && j.total.frames, dupFrames: j.dupFrames, worlds: Object.keys(j.worlds || {}).join(',') });
        res.notes.push(`報告: ${lines.slice(0, 3).join(' | ')}`);
        res.notes.push(`XRFrame無しの重複呼び出し (dupFrames): ${j.dupFrames} / ${j.total && j.total.frames} フレーム (XR中も window の rAF 列が動いているかの目安)`);
      }
      if (!c.ls) res.failures.push('?diag: 報告が localStorage に保存されていない');
    }
    // 2) ?diag で読み直すと「前回の報告」カード
    await page.goto(`${ctx.baseUrl}/index.html?diag`, { waitUntil: 'load' });
    const prev = await page.waitForSelector('#diagCard', { timeout: 5000 }).then(() => page.evaluate(() => document.getElementById('diagCard').textContent.includes('前回の報告')), () => false);
    if (!prev) res.failures.push('?diag: 読み直した時に「前回の報告」カードが出ない');

    // 3) パラメータ無し: 診断の痕跡が一切無い (カード・console.error の差し替え・リスナー・報告の保存)
    const lsBefore = await page.evaluate((k) => localStorage.getItem(k), DG_KEY);
    await page.goto(`${ctx.baseUrl}/index.html`, { waitUntil: 'load' });
    await page.waitForFunction(() => !!document.querySelector('#modeGrid .mode'), null, { timeout: 30000 });
    await sleep(300);
    const lPlain = await windowListeners(page);
    const plain = await page.evaluate(() => ({ drone: !!window.__drone, card: !!document.getElementById('diagCard'), ceNative: /\[native code\]/.test(Function.prototype.toString.call(console.error)) }));
    const extra = Object.keys(lDiag).filter((t) => (lDiag[t] || 0) > (lPlain[t] || 0));
    res.metrics.diagListeners = extra.join(',') || 'なし';
    res.notes.push(`window のリスナー: ?diag ${JSON.stringify(lDiag)} / 無し ${JSON.stringify(lPlain)}`);
    if (!extra.length) res.failures.push('?diag でも診断のリスナー (error / unhandledrejection / keydown) が増えない (診断が動いていない)');
    if (lPlain.unhandledrejection) res.failures.push(`パラメータ無しなのに unhandledrejection のリスナーがある (${lPlain.unhandledrejection})`);
    if (plain.card) res.failures.push('パラメータ無しなのに診断カードがある (前回の報告が保存されていても出してはいけない)');
    if (plain.drone) res.failures.push('パラメータ無しなのに window.__drone がある');
    if (!plain.ceNative) res.failures.push('パラメータ無しなのに console.error が差し替えられている');
    // パラメータ無しでセッション → 終了: カードも報告の保存も無い
    await startViaUi(page, 'mr');
    await page.waitForFunction(() => window.__qaSession && window.__qaPerf.frames >= 40, null, { polling: 100, timeout: 60000 });
    await endSession(page);
    await sleep(500);
    const after = await page.evaluate((k) => ({ card: !!document.getElementById('diagCard'), ls: localStorage.getItem(k) }), DG_KEY);
    if (after.card) res.failures.push('パラメータ無しのセッション終了後に診断カードが出た');
    if (after.ls !== lsBefore) res.failures.push('パラメータ無しのセッションで診断の報告が保存 (上書き) された');
  });
}

// ---------------------------------------------------------------- 決定性: 固定の時計・乱数・入力スクリプトで MR 自動 → 手動の軌跡を記録
export const PHYS_N = 600;           // XRフレーム数 (1/72 秒刻み = 約 8.3 秒)
const PHYS_MANUAL_FROM = 300;        // この XRフレームで A (自動 → 手動)
async function physicsRun(ctx) {
  const res = newResult();
  let traj = null;
  await withPage(ctx, res, openApp, async (q) => {
    const { page } = q;
    await page.evaluate(([N]) => {
      const d = window.__drone, c = window.__xrdev.controllers;
      const btn = (h, id, v) => c[h].updateButtonValue(id, v), stick = (h, x, y) => c[h].updateAxes('thumbstick', x, y);
      const traj = window.__qaTraj = [];
      // 入力スクリプト (XRフレーム番号で決める。実時間・フレームレートに依らない)
      window.__qaOnXrFrame = (n) => {
        if (n === 30) btn('right', 'b-button', 1); if (n === 34) btn('right', 'b-button', 0);            // 離陸 → 自動飛行
        if (n === 300) btn('right', 'a-button', 1); if (n === 304) btn('right', 'a-button', 0);          // 手動へ
        if (n === 320) stick('right', 0, -1);                                                               // 前進
        if (n === 420) { stick('right', 0, 0); stick('left', 1, 0); }                                       // 旋回
        if (n === 480) { stick('left', 0, 0); stick('right', -0.6, 0.3); }                                  // 斜め
        if (n === 540) stick('right', 0, 0);
      };
      window.__qaAfterXrFrame = (n) => { if (n < N) traj.push([n, d.pos.x, d.pos.y, d.pos.z, d.sim.yaw, d.sim.state, d.sim.mode, d.sim.t]); };
      if (d.natSetSeed) d.natSetSeed(12345);
      window.__qaSeedRandom(12345);
      Object.assign(window.__qaClock, { on: true, t: 100000, step: 1000 / 72 });
    }, [PHYS_N]);
    await startViaUi(page, 'mr');
    await page.waitForFunction((N) => window.__qaTraj.length >= N, PHYS_N, { polling: 100, timeout: 90000 });
    traj = await page.evaluate(() => window.__qaTraj.slice());
    await loopCheck(page, res, '決定性の走行');
  });
  return { res, traj };
}
function trajDev(a, b, from = 0, to = Infinity) {
  let dp = 0, dy = 0, at = -1;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i][0] < from || a[i][0] >= to) continue;
    const d = Math.hypot(a[i][1] - b[i][1], a[i][2] - b[i][2], a[i][3] - b[i][3]);
    const y = Math.abs(Math.atan2(Math.sin(a[i][4] - b[i][4]), Math.cos(a[i][4] - b[i][4])));
    if (d > dp) { dp = d; at = a[i][0]; } if (y > dy) dy = y;
  }
  return { pos: dp, yaw: dy, at };
}
export { trajDev };
async function physics(ctx) {
  const res = newResult();
  const A = await physicsRun(ctx), B = await physicsRun(ctx);
  for (const [tag, r] of [['1回目', A.res], ['2回目', B.res]]) { for (const f of r.failures) res.failures.push(`${tag}: ${f}`); if (!res.errors) res.errors = r.errors; }
  for (const k of ['loopXrFrames', 'renderOutsideXr', 'simOutsideXr']) res.metrics[k] = A.res.metrics[k];
  if (A.traj && B.traj) {
    const a = A.traj, b = B.traj;
    if (a.length < PHYS_N || b.length < PHYS_N) res.failures.push(`軌跡が短い (${a.length}/${b.length})`);
    const flew = a.some((s) => s[5] === 2), manual = a.some((s) => s[6] === 1), last = a[a.length - 1];
    const travel = Math.hypot(last[1] - a[0][1], last[3] - a[0][3]);
    if (!flew) res.failures.push('スクリプトで離陸しない (決定性の比較が無意味)');
    if (!manual) res.failures.push('スクリプトで手動に切り替わらない');
    const all = trajDev(a, b), au = trajDev(a, b, 0, PHYS_MANUAL_FROM), ma = trajDev(a, b, PHYS_MANUAL_FROM);
    Object.assign(res.metrics, { frames: a.length, selfDevM: all.pos, selfDevYaw: all.yaw, selfDevAutoM: au.pos, selfDevManualM: ma.pos, travelM: round(travel, 3), finalPos: [last[1], last[2], last[3]].map((v) => round(v, 4)).join(',') });
    res.notes.push(`同じ版の2回の差: 位置 最大 ${all.pos.toExponential(2)}m (自動 ${au.pos.toExponential(2)} / 手動 ${ma.pos.toExponential(2)}) ヨー最大 ${all.yaw.toExponential(2)}rad${all.at >= 0 ? ` 最初に最大となる XRフレーム ${all.at}` : ''}`);
    res.notes.push(`走行: 水平移動 ${travel.toFixed(2)}m / 最終位置 ${res.metrics.finalPos} / sim.t ${last[7].toFixed(3)}s`);
    if (all.pos > 1e-6 || all.yaw > 1e-6) res.failures.push(`決定性: 同じ入力・同じ時計・同じ乱数で2回走らせた軌跡がずれる (位置 最大 ${all.pos.toExponential(2)}m, ヨー ${all.yaw.toExponential(2)}rad)`);
  }
  res.data = { traj: A.traj };
  return finish(res);
}


// ---------------------------------------------------------------- soak: ワールド切替・セッション再入場の繰り返しで増え続けるものが無いか
/** 自然の写真素材が揃うまで待つ (初回の読み込みを後の計測に混ぜないため)。vrPhotoLine が無い版は何もしない */
async function waitNaturePhotos(page, timeout = 45000) {
  const has = await page.evaluate(() => typeof window.__drone.vrPhotoLine === 'function');
  if (!has) return { ok: true, line: 'n/a' };
  const ok = await page.waitForFunction(() => { const l = window.__drone.vrPhotoLine(); return l && !/…|✗|×/.test(l); }, null, { polling: 200, timeout }).then(() => true, () => false);
  return { ok, line: await page.evaluate(() => window.__drone.vrPhotoLine()) };
}
/** listeners を CDP で数える (window と document) */
async function targetListeners(cdp, expr) {
  const { result } = await cdp.send('Runtime.evaluate', { expression: expr });
  const { listeners } = await cdp.send('DOMDebugger.getEventListeners', { objectId: result.objectId });
  const m = {}; for (const l of listeners) m[l.type] = (m[l.type] || 0) + 1;
  await cdp.send('Runtime.releaseObject', { objectId: result.objectId }).catch(() => {});
  return m;
}
const sumVals = (m) => Object.values(m).reduce((a, b) => a + b, 0);
/** リソースのスナップショット: three の geometries/textures/programs・シーンの Object3D 数・リスナー・タイマー・GC 後のJSヒープ・AudioContext */
async function snapshot(page) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const wl = await targetListeners(cdp, 'window'), dl = await targetListeners(cdp, 'document');
    await cdp.send('HeapProfiler.enable').catch(() => {});
    await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage');
    const heap = await cdp.send('Runtime.getHeapUsage');
    const p = await page.evaluate(() => {
      const d = window.__drone, i = d.renderer.info; let obj = 0; d.scene.traverse(() => { obj++; });
      const t = window.__qaTimers;
      return { geo: i.memory.geometries, tex: i.memory.textures, prog: i.programs ? i.programs.length : null, obj, ivs: t ? t.intervals() : null, tos: t ? t.timeouts() : null, audio: d.audio && d.audio.ctx ? d.audio.ctx.state : 'none', world: d.world.id };
    });
    return { ...p, heapMB: round(heap.usedSize / 1048576, 2), wl: sumVals(wl), dl: sumVals(dl), wlT: wl, dlT: dl };
  } finally { await cdp.detach().catch(() => {}); }
}
/** 2つのスナップショットの差 (増えたら失敗にするカウンタ)。戻り値: 増えたものの説明の配列 */
function snapGrowth(a, b) {
  const g = [];
  for (const [k, label] of [['geo', 'geometries'], ['tex', 'textures'], ['prog', 'programs'], ['obj', 'シーンの Object3D'], ['ivs', '生きている setInterval'], ['wl', 'window リスナー'], ['dl', 'document リスナー']]) {
    if (a[k] != null && b[k] != null && b[k] > a[k]) g.push(`${label} ${a[k]} → ${b[k]} (+${b[k] - a[k]})`);
  }
  for (const [tag, ka] of [['window', 'wlT'], ['document', 'dlT']]) for (const t of new Set([...Object.keys(a[ka]), ...Object.keys(b[ka])])) { const x = a[ka][t] || 0, y = b[ka][t] || 0; if (y > x) g.push(`${tag} の ${t} リスナー ${x} → ${y}`); }
  return g;
}
const snapLine = (s) => `geo=${s.geo} tex=${s.tex} prog=${s.prog} obj=${s.obj} setInterval=${s.ivs} setTimeout待ち=${s.tos} win/doc リスナー=${s.wl}/${s.dl} heap=${s.heapMB}MB audio=${s.audio}`;
function putSnap(res, tag, s) { for (const [k, v] of Object.entries({ geo: s.geo, tex: s.tex, prog: s.prog, obj: s.obj, ivs: s.ivs, tos: s.tos, wl: s.wl, dl: s.dl, heapMB: s.heapMB, audio: s.audio })) res.metrics[`${tag}_${k}`] = v; }
/** 開始画面から開始: 説明画面 (#btn) が出ていればそのボタン、メニューが出ていればカードから */
async function startAgain(page, mode) {
  // ?debug は ?diag も有効にするので、セッション終了後は診断レポートカード (#diagCard) が開始ボタンに被さる: 「閉じる」で閉じてから押す
  await page.evaluate(() => { const c = document.getElementById('diagCard'); const b = c && Array.from(c.querySelectorAll('button')).find((x) => x.textContent === '閉じる'); if (b) b.click(); });
  if (await page.isVisible('#btn').catch(() => false)) { await page.waitForSelector('#btn:not([disabled])', { timeout: 10000 }); await page.click('#btn'); }
  else await startViaUi(page, mode);
}

async function soak(ctx) {
  const res = newResult();
  return withPage(ctx, res, openApp, async (q) => {
    const { page } = q;
    const has = await page.evaluate(() => ({ next: Array.isArray(window.__drone.WORLD_NEXT), t: !!window.__qaTimers }));
    if (!has.next) throw new Error('WORLD_NEXT が公開されていない');
    await startViaUi(page, 'mr');
    await waitReady(page, 0);
    await waitFrames(page, 20);
    // --- Phase A: ワールド一周 (MR → MR試験 → 自然 → 試験場 → MR) ---
    const cycle = async (first) => {
      for (let i = 0; i < 4; i++) {
        const from = await page.evaluate(() => window.__drone.world.id);
        const to = await page.evaluate(() => window.__drone.WORLD_NEXT[window.__drone.world.id]);
        const ok = await page.evaluate((t) => window.__drone.vrRequestWorld(t), to);
        if (!ok) throw new Error(`vrRequestWorld(${to}) が拒否された (from ${from})`);
        await waitReady(page, to).catch((e) => { throw new Error(`ワールド ${from} → ${to} に入れない: ${firstLine(e)}`); });
        if (first && to === 1) { const ph = await waitNaturePhotos(page); if (!ph.ok) res.failures.push(`写真素材が揃わない: ${ph.line}`); }
        await waitFrames(page, 20);
      }
    };
    // 一周目 (W1) は初回の生成・コンパイル。自然の2回目の訪問で programs が +2 増える (写真素材の材質の遅延コンパイル。3周目以降は増えない) ことを実測したので、
    // 二周目の後を S1、四周目の後を S3 (= S1 から2周増やした後) とする。W1 → S1 の増加は note に出す (失敗にはしない)
    await cycle(true);
    const W1 = await snapshot(page);
    await cycle(false);
    const S1 = await snapshot(page);
    await cycle(false); await cycle(false);
    const S3 = await snapshot(page);
    putSnap(res, 'a0', W1);
    { const g0 = snapGrowth(W1, S1); if (g0.length) res.notes.push(`ウォームアップ (一周目の後 → 二周目の後) の増加 (有限, 判定には含めない): ${g0.join(' / ')}`); }
    putSnap(res, 'a1', S1); putSnap(res, 'a3', S3);
    res.notes.push(`Phase A (ワールド一周を 計4回: S1=二周目の後 / S3=四周目の後): W1 ${snapLine(W1)}`);
    res.notes.push(`Phase A: S1 ${snapLine(S1)}`);
    res.notes.push(`Phase A: S3 ${snapLine(S3)}`);
    const gA = snapGrowth(S1, S3);
    if (gA.length) res.failures.push(`Phase A (二周目の後 S1 → 四周目の後 S3) で増加: ${gA.join(' / ')}`);
    const hd = S3.heapMB - S1.heapMB, hp = hd / S1.heapMB;
    res.metrics.a_heapDeltaMB = round(hd, 2);
    if (hd > 8 || hp > 0.15) res.notes.push(`注意 (警告のみ): JSヒープ増加 ${S1.heapMB} → ${S3.heapMB} MB (+${hd.toFixed(2)}MB, +${(hp * 100).toFixed(1)}%)。GC のゆらぎの可能性`);
    else res.notes.push(`JSヒープ ${S1.heapMB} → ${S3.heapMB} MB (+${hd.toFixed(2)}MB, +${(hp * 100).toFixed(1)}%) 閾値内`);
    if (S3.tos > S1.tos) res.notes.push(`参考: 未発火の setTimeout ${S1.tos} → ${S3.tos}`);

    // --- Phase B: セッションの終了 → 再開始 ×3 (各セッションで自然に1回入る) ---
    let Sb1 = null, Sb3 = null;
    const loopFails = [];
    for (let k = 1; k <= 3; k++) {
      if (k > 1) {
        await startAgain(page, 'mr');
        await waitReady(page, 0).catch((e) => { throw new Error(`セッション${k}: MR に入れない: ${firstLine(e)}`); });
      }
      await page.evaluate(() => window.__qaLoopReset());
      await waitFrames(page, 20);
      for (const w of [1, 0]) {
        const ok = await page.evaluate((t) => window.__drone.vrRequestWorld(t), w);
        if (!ok) throw new Error(`セッション${k}: vrRequestWorld(${w}) が拒否された`);
        await waitReady(page, w).catch((e) => { throw new Error(`セッション${k}: ワールド ${w} に入れない: ${firstLine(e)}`); });
        await waitFrames(page, 20);
      }
      const before = res.failures.length;
      await loopCheck(page, res, `セッション${k}`);
      loopFails.push(...res.failures.slice(before));
      res.metrics[`b${k}_renderOut`] = res.metrics.renderOutsideXr; res.metrics[`b${k}_simOut`] = res.metrics.simOutsideXr; res.metrics[`b${k}_xrFrames`] = res.metrics.loopXrFrames;
      await endSession(page);
      await sleep(300);
      if (k === 1) Sb1 = await snapshot(page);
      if (k === 3) Sb3 = await snapshot(page);
    }
    putSnap(res, 'b1', Sb1); putSnap(res, 'b3', Sb3);
    res.notes.push(`Phase B (開始画面で計測): S_b1 ${snapLine(Sb1)}`);
    res.notes.push(`Phase B: S_b3 ${snapLine(Sb3)}`);
    const gB = snapGrowth(Sb1, Sb3);
    if (gB.length) res.failures.push(`Phase B (1回目のセッション終了後 → 3回目の終了後) で増加: ${gB.join(' / ')}`);
    const hdB = Sb3.heapMB - Sb1.heapMB, hpB = hdB / Sb1.heapMB;
    res.metrics.b_heapDeltaMB = round(hdB, 2);
    if (hdB > 8 || hpB > 0.15) res.notes.push(`注意 (警告のみ): Phase B の JSヒープ ${Sb1.heapMB} → ${Sb3.heapMB} MB (+${hdB.toFixed(2)}MB, +${(hpB * 100).toFixed(1)}%)`);
    else res.notes.push(`Phase B の JSヒープ ${Sb1.heapMB} → ${Sb3.heapMB} MB (+${hdB.toFixed(2)}MB, +${(hpB * 100).toFixed(1)}%) 閾値内`);
    if (Sb3.tos > Sb1.tos) res.notes.push(`参考: Phase B の未発火 setTimeout ${Sb1.tos} → ${Sb3.tos}`);
    res.notes.push(`二重ループ (各セッション, XRフレーム/外で描画/合間に sim 進行): ${[1, 2, 3].map((k) => `${res.metrics[`b${k}_xrFrames`]}/${res.metrics[`b${k}_renderOut`]}/${res.metrics[`b${k}_simOut`]}`).join(' , ')}${loopFails.length ? ' → NG' : ''}`);
  });
}

// ---------------------------------------------------------------- natdet: 自然ワールドの決定性 (別ページ2つで同じ地形・木・岩になるか) + geometry の内訳
/** ページ内で指紋の材料を作る。{ terrain, ground, objects, geoms } それぞれ文字列/数の配列 */
function natCollect() {
  const d = window.__drone, T = d.THREE, S = d.C.VR_SIZE, half = S / 2, N = 40, r4 = (v) => Math.round(v * 1e4) / 1e4;
  const terrain = [], ground = [];
  for (let iz = 0; iz <= N; iz++) for (let ix = 0; ix <= N; ix++) { const x = -half + S * ix / N, z = -half + S * iz / N; terrain.push(r4(d.terrainHeight(x, z))); ground.push(r4(d.vrGround(x, z))); }
  const fnv = (arr) => { let h = 2166136261 >>> 0; for (let i = 0; i < arr.length; i++) { h ^= Math.round(arr[i] * 1e4) | 0; h = Math.imul(h, 16777619) >>> 0; } return h.toString(16); };
  const objects = [];
  const walk = (o, path) => {
    const nm = path + '/' + (o.name || o.type);
    if (o.isMesh || o.isPoints || o.isLine) {
      const g = o.geometry, pa = g && g.attributes && g.attributes.position;
      const e = { n: nm, t: o.type, pos: [r4(o.position.x), r4(o.position.y), r4(o.position.z)], sc: [r4(o.scale.x), r4(o.scale.y), r4(o.scale.z)], vis: o.visible, v: pa ? pa.count : 0, idx: g && g.index ? g.index.count : 0 };
      if (pa) { const a = pa.array, st = Math.max(1, Math.floor(pa.count / 4)) * pa.itemSize; e.s = []; for (let i = 0; i < 4 && i * st < a.length; i++) e.s.push(r4(a[i * st]), r4(a[i * st + 1]), r4(a[i * st + 2])); e.ph = fnv(a); }
      if (/vrSocks|Cloud|cloud/.test(nm)) { e.dyn = true; delete e.ih; }   // 風・時間で毎フレーム動くもの (吹き流し・雲) は位置/行列を指紋に入れない
      if (o.isInstancedMesh && !e.dyn) { e.cnt = o.count; e.ih = fnv(o.instanceMatrix.array.subarray(0, o.count * 16)); e.i0 = Array.from(o.instanceMatrix.array.subarray(0, 16)).map(r4); }
      objects.push(e);
    } else if (o.isObject3D && o.children.length === 0 && o.parent !== d.scene) objects.push({ n: nm, t: o.type, pos: [r4(o.position.x), r4(o.position.y), r4(o.position.z)] });
    for (const c of o.children) walk(c, nm);
  };
  walk(d.vrw.group, '');
  // 高さ配列そのもの・木の配列
  const vw = d.vrw;
  const extra = { heights: vw.heights ? fnv(vw.heights) : null, nTree: vw.nTree, tx: vw.tx ? fnv(vw.tx.subarray(0, vw.nTree)) : null, tz: vw.tz ? fnv(vw.tz.subarray(0, vw.nTree)) : null, th: vw.th ? fnv(vw.th.subarray(0, vw.nTree)) : null };
  // geometry の内訳: シーン内 (親が全て visible) のメッシュが参照する geometry を uuid で一意に
  const seen = new Map();
  const vis = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  d.scene.traverse((o) => {
    if (!(o.isMesh || o.isPoints || o.isLine) || !o.geometry) return;
    const g = o.geometry; if (seen.has(g.uuid)) { if (vis(o)) seen.get(g.uuid).vis = true; return; }
    const pa = g.attributes.position;
    seen.set(g.uuid, { name: o.name || g.name || '', gt: g.type, mt: o.type + (o.isInstancedMesh ? `×${o.count}` : ''), v: pa ? pa.count : 0, idx: g.index ? g.index.count : 0, vis: vis(o) });
  });
  const geoms = Array.from(seen.values()).sort((a, b) => (a.name + a.gt + a.mt).localeCompare(b.name + b.gt + b.mt) || a.v - b.v);
  const i = d.renderer.info;
  return { terrain, ground, objects, extra, geoms, info: { geometries: i.memory.geometries, textures: i.memory.textures } };
}
const sha1 = (v) => crypto.createHash('sha1').update(JSON.stringify(v)).digest('hex');
async function natFingerprint(ctx, res, tag) {
  let out = null;
  await withPage(ctx, res, openApp, async (q) => {
    const { page } = q;
    const sd = await page.evaluate(() => { window.__qaSeedRandom(12345); const d = window.__drone; if (typeof d.natSetSeed === 'function') { d.natSetSeed(12345); return true; } return false; });
    await startViaUi(page, 'mr');
    await waitReady(page, 0);
    const ok = await page.evaluate(() => window.__drone.vrRequestWorld(1));
    if (!ok) throw new Error('vrRequestWorld(1) が拒否された');
    await waitReady(page, 1);
    const ph = await waitNaturePhotos(page);
    if (!ph.ok) res.failures.push(`${tag}: 写真素材が揃わない: ${ph.line}`);
    await waitFrames(page, 30);
    await page.evaluate(() => { window.__drone.dbg.freeze = true; });
    await waitFrames(page, 5);
    out = await page.evaluate(natCollect);
    out.seeded = sd; out.photo = ph.line;
  });
  return out;
}
async function natdet(ctx) {
  const res = newResult();
  const A = await natFingerprint(ctx, res, '1回目'), B = await natFingerprint(ctx, res, '2回目');
  if (!A || !B) { res.failures.push('指紋を取れなかった'); return finish(res); }
  if (!A.seeded) res.notes.push('natSetSeed が無い版: 自然のシード固定をスキップ');
  const comps = { 地形の高さ: [A.terrain, B.terrain], vrGround: [A.ground, B.ground], 配置の配列: [A.extra, B.extra], メッシュ群: [A.objects, B.objects], geometry内訳: [A.geoms, B.geoms] };
  const fp = {};
  for (const [name, [a, b]] of Object.entries(comps)) {
    const ha = sha1(a), hb = sha1(b); fp[name] = ha.slice(0, 10);
    if (ha !== hb) {
      let where = '';
      if (Array.isArray(a) && Array.isArray(b)) {
        const n = Math.max(a.length, b.length); let i = 0; while (i < n && JSON.stringify(a[i]) === JSON.stringify(b[i])) i++;
        where = ` 最初の差 [${i}]: ${JSON.stringify(a[i])} vs ${JSON.stringify(b[i])}`;
        if (name.startsWith('地形') || name === 'vrGround') { const N = 41; where += ` (格子 ix=${i % N}, iz=${Math.floor(i / N)})`; }
      } else where = ` ${JSON.stringify(a)} vs ${JSON.stringify(b)}`;
      res.failures.push(`非決定的: ${name} が2回で違う.${where.slice(0, 600)}`);
    }
  }
  const total = sha1(comps);
  res.metrics.fingerprint = total.slice(0, 12);
  res.metrics.fpParts = Object.entries(fp).map(([k, v]) => `${k}=${v}`).join(' ');
  res.metrics.geometries = A.info.geometries; res.metrics.textures = A.info.textures;
  res.metrics.meshes = A.objects.length; res.metrics.nTree = A.extra.nTree;
  res.metrics.natGeoms = A.geoms.length;
  res.metrics.geomList = A.geoms.filter((g) => g.vis).map((g) => `${g.name || g.gt}:${g.mt}:${g.v}`).join(' | ');
  res.notes.push(`指紋 (sha1 先頭12桁) ${total.slice(0, 12)} / 構成 ${res.metrics.fpParts}`);
  res.notes.push(`自然ワールド: geometries ${A.info.geometries} / textures ${A.info.textures} / vrw.group 内のメッシュ類 ${A.objects.length} / 木 ${A.extra.nTree} / 写真 ${A.photo}`);
  res.notes.push(`シーン内 geometry の内訳 (一意, 表示中 ${A.geoms.filter((g) => g.vis).length} / 全 ${A.geoms.length}): name | geometry型 | メッシュ型 | 頂点数 | index数 | 表示`);
  for (const g of A.geoms) res.notes.push(`  ${g.name || '(無名)'} | ${g.gt} | ${g.mt} | v=${g.v} | idx=${g.idx} | ${g.vis ? '表示' : '非表示'}`);
  return finish(res);
}

export const SCENARIOS = {
  boot,
  'mode:mr': modeScenario('mr'),
  'mode:nature': modeScenario('nature'),
  'mode:exam': modeScenario('exam'),
  'mode:mrexam': modeScenario('mrexam'),
  input,
  multi,
  diag,
  physics,
  soak,
  natdet,
};
