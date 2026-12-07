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
      // 比較用のヒープは GC 後の値 (performance.memory はその時の GC 状況で数MB揺れ、版どうしの比較で誤って「悪化」になる)
      let gcHeap = null;
      try { const cdp = await page.context().newCDPSession(page); await cdp.send('HeapProfiler.enable').catch(() => {}); await cdp.send('HeapProfiler.collectGarbage'); await cdp.send('HeapProfiler.collectGarbage'); gcHeap = (await cdp.send('Runtime.getHeapUsage')).usedSize; await cdp.detach().catch(() => {}); } catch (e) { res.notes.push('GC 後のヒープを取れなかった: ' + e.message); }
      Object.assign(res.metrics, {
        frames: data.times.length, fps: round(data.times.length / wall, 1),
        frameMsMedian: round(median(data.times)), frameMsP95: round(pct(data.times, 95)), frameMsMean: round(mean(data.times)),
        syncMsMedian: round(median(data.sync)), syncMsP95: round(pct(data.sync, 95)), intervalMsMedian: round(median(data.intervals)),
        drawCalls: median(data.calls), triangles: median(data.tris), geometries: r.geometries, textures: r.textures, programs: r.programs,
        heapMB: gcHeap != null ? round(gcHeap / 1048576, 1) : r.heap == null ? null : round(r.heap / 1048576, 1), heapRawMB: r.heap == null ? null : round(r.heap / 1048576, 1), heapGrowthMB: r.heap == null || mem0 == null ? null : round((r.heap - mem0) / 1048576, 1),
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

// ---------------------------------------------------------------- netfail: マルチプレイの異常系 (偽の PeerJS。実通信なし)
/** 偽の PeerJS (window.Peer)。アプリの loadPeerJS は window.Peer があれば CDN を読まない。
 *  設定は window.__fakeCfg: { taken: [ID...] (使用中), reconnect: 'collide' | 'unreachable' | 'inflight' | 'ok', inflightMs, peerUnavailableMs }。
 *  呼び出しの記録は window.__fakePeer = { constructed, reconnectCalls, connectCalls, instances }。 */
function installFakePeer() {
  window.__fakeCfg = { taken: [], reconnect: 'ok', inflightMs: 3000, peerUnavailableMs: 300 };
  window.__fakePeer = { constructed: [], reconnectCalls: [], connectCalls: [], instances: [] };
  class Emitter {
    constructor() { this._h = {}; }
    on(ev, fn) { (this._h[ev] || (this._h[ev] = [])).push(fn); return this; }
    off(ev, fn) { const a = this._h[ev]; if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); } return this; }
    emit(ev, ...args) { for (const fn of (this._h[ev] || []).slice()) { try { fn(...args); } catch (e) { setTimeout(() => { throw e; }, 0); } } return this; }
  }
  class FakeConn extends Emitter {
    constructor(peer, id, opts) {
      super(); this.peer = id; this.label = (opts && opts.label) || ''; this.metadata = opts && opts.metadata; this.open = false; this.dataChannel = { bufferedAmount: 0 }; this.sent = 0;
    }
    send() { this.sent++; }
    close() { if (this.closed) return; this.closed = true; this.open = false; }
  }
  class FakePeer extends Emitter {
    constructor(id, opts) {
      super(); this.id = id; this.options = opts; this.open = false; this.disconnected = false; this.destroyed = false; this.conns = [];
      window.__fakePeer.constructed.push(id); window.__fakePeer.instances.push(this);
      setTimeout(() => {
        if (this.destroyed) return;
        if (window.__fakeCfg.taken.includes(id)) { this.emit('error', { type: 'unavailable-id', message: `ID \`${id}\` is taken` }); this.destroy(); return; }
        this.open = true; this.emit('open', id);
      }, 0);
    }
    /** シグナリングが切れた状態にする (サーバー到達不能・回線断) */
    _lose() { this.open = false; this.disconnected = true; this.emit('disconnected', this.id); }
    reconnect() {
      window.__fakePeer.reconnectCalls.push(performance.now());
      if (this.destroyed || !this.disconnected) return;
      const mode = window.__fakeCfg.reconnect;
      if (mode === 'ok') { this.disconnected = false; setTimeout(() => { if (this.destroyed) return; this.open = true; this.emit('open', this.id); }, 10); return; }
      this.disconnected = false;   // PeerJS も reconnect() で先に disconnected=false にして、サーバーへ繋ぎ直す
      const ms = mode === 'inflight' ? window.__fakeCfg.inflightMs : 10;
      setTimeout(() => {
        if (this.destroyed) return;
        this.disconnected = true; this.open = false;
        if (mode === 'collide') this.emit('error', { type: 'unavailable-id', message: `ID \`${this.id}\` is taken` });
        else this.emit('error', { type: 'network', message: 'Lost connection to server.' });
        this.emit('disconnected', this.id);
      }, ms);
    }
    disconnect() { if (this.disconnected) return; this.disconnected = true; this.open = false; this.emit('disconnected', this.id); }
    destroy() { if (this.destroyed) return; this.destroyed = true; this.open = false; this.disconnected = true; for (const c of this.conns) c.close(); this.emit('disconnected', this.id); this.emit('close'); }
    connect(peerId, opts) {
      window.__fakePeer.connectCalls.push({ t: performance.now(), open: this.open, disconnected: this.disconnected, peerId });
      const c = new FakeConn(this, peerId, opts); this.conns.push(c);
      const ms = window.__fakeCfg.peerUnavailableMs;
      if (ms > 0) setTimeout(() => { if (!this.destroyed && !c.closed) this.emit('error', { type: 'peer-unavailable', message: `Could not connect to peer ${peerId}` }); }, ms);   // 居ないスロット: サーバーの EXPIRE 相当
      return c;
    }
  }
  window.Peer = FakePeer;
}

async function openNetApp(ctx) {
  const q = await newQaPage(ctx.browser, ctx.injectPath, ctx.track);
  await q.page.addInitScript(installFakePeer);
  await q.page.goto(`${ctx.baseUrl}/index.html?debug`, { waitUntil: 'load' });
  await q.page.waitForFunction(() => !!document.querySelector('#modeGrid .mode') && !!window.__drone, null, { timeout: 30000 });
  return q;
}
/** 観戦者として参加 (XR不要)。net.ready & status=ready まで待つ */
async function netJoinReady(page, cfg) {
  // 本物の観戦開始経路 (startSpectator: spec.on = true → netJoin)。netFail の自動再参加は spec.on の間だけ働く
  await page.evaluate((c) => { Object.assign(window.__fakeCfg, c || {}); window.__drone.startSpectator('qa-room'); }, cfg);
  await page.waitForFunction(() => { const n = window.__drone.netStatus(); return n.ready && n.status === 'ready'; }, null, { polling: 50, timeout: 10000 });
}
const fakeState = (page) => page.evaluate(() => {
  const f = window.__fakePeer, n = window.__drone.netStatus(), p = window.__drone.net.peer;
  return { constructed: f.constructed.slice(), reconnects: f.reconnectCalls.map((t) => Math.round(t)), connects: f.connectCalls.map((c) => ({ ...c, t: Math.round(c.t) })), status: n.status, ready: n.ready, slot: n.slot, on: n.on,
    peerId: p ? p.id : null, peerIsFake: p ? window.__fakePeer.instances.includes(p) : null, peerDisc: p ? p.disconnected : null, peerOpen: p ? p.open : null, now: Math.round(performance.now()) };
});

async function netfail(ctx) {
  const res = newResult();
  const sub = (name, fn) => withPage(ctx, res, openNetApp, async (q) => { try { await fn(q); } catch (e) { res.failures.push(`${name}: 例外 ${firstLine(e)}`); } }, {});

  // (a) 再接続でスロットの衝突 (その間に同じIDを他人が取った): PeerJS は error(unavailable-id) → disconnected を出す。そのIDは諦めて新しい Peer で入り直すべき
  await sub('(a)', async ({ page }) => {
    await netJoinReady(page, { reconnect: 'collide' });
    const id0 = await page.evaluate(() => window.__fakePeer.constructed[0]);
    // シグナリング断。その間に同じIDは他人が取った (入り直す時は同じIDが使用中)
    await page.evaluate(() => { window.__fakeCfg.taken.push(window.__fakePeer.instances[0].id); window.__fakePeer.instances[0]._lose(); });
    const t0 = Date.now();
    await page.waitForFunction(() => window.__fakePeer.constructed.length >= 2, null, { polling: 100, timeout: 10000 }).catch(() => {});
    await page.waitForFunction(() => { const n = window.__drone.netStatus(); return window.__fakePeer.constructed.length >= 2 && n.ready && n.status === 'ready'; }, null, { polling: 100, timeout: Math.max(500, 10500 - (Date.now() - t0)) }).catch(() => {});
    const st = await fakeState(page);
    res.metrics.a_constructed = st.constructed.length; res.metrics.a_reconnects = st.reconnects.length; res.metrics.a_status = st.status; res.metrics.a_ready = st.ready;
    res.notes.push(`(a) 最初のID ${id0} / 構築した Peer: ${st.constructed.join(', ')} / reconnect() ${st.reconnects.length}回 / status=${st.status} ready=${st.ready}`);
    if (st.constructed.length < 2) res.failures.push(`(a) ID衝突後に新しい Peer を作って入り直さない (10秒で構築 ${st.constructed.length}個・reconnect() ${st.reconnects.length}回・status=${st.status} ready=${st.ready}): 同じ Peer に reconnect() を繰り返すだけで 'reconnecting' のまま`);
    else if (!(st.ready && st.status === 'ready')) res.failures.push(`(a) 新しい Peer は作ったが入り直せていない (status=${st.status} ready=${st.ready})`);
    else if (st.status === 'reconnecting') res.failures.push('(a) status が reconnecting のまま');
  });

  // (b) 再接続の指数バックオフ: サーバー到達不能。式は index.html netTickBody: reconnectN++ → 次は now + min(1000*2^n, 15000) ms (= 2,4,8,15,15…秒)
  //     最初の1回は 'disconnected' ハンドラの reconnectAt=now+500ms。20秒間の期待回数 = 約4 (t≈0.6, 2.8, 6.8, 14.8 秒)
  await sub('(b)', async ({ page }) => {
    await netJoinReady(page, { reconnect: 'unreachable', peerUnavailableMs: 0 });
    await page.evaluate(() => window.__fakePeer.instances[0]._lose());
    await sleep(20000);
    const st = await fakeState(page);
    const exp = [0.6, 2.8, 6.8, 14.8].filter((t) => t <= 20).length;   // 4
    res.metrics.b_reconnectCalls = st.reconnects.length; res.metrics.b_expected = exp; res.metrics.b_status = st.status;
    res.notes.push(`(b) 20秒間の reconnect() = ${st.reconnects.length}回 (指数バックオフの期待値 約${exp}回, 許容 ${exp * 2}回以下) / status=${st.status} / 呼び出し間隔(ms): ${st.reconnects.slice(1).map((t, i) => t - st.reconnects[i]).slice(0, 12).join(',')}${st.reconnects.length > 13 ? ',…' : ''}`);
    if (st.reconnects.length > exp * 2) res.failures.push(`(b) 再接続のバックオフが効いていない: 20秒間で reconnect() ${st.reconnects.length}回 (期待 約${exp}回, 上限 ${exp * 2}回): 'disconnected' のたびに reconnectAt が now+500ms に戻る`);
    if (st.reconnects.length === 0) res.failures.push('(b) reconnect() が一度も呼ばれない (テスト不成立)');
  });

  // (c) シグナリングが open でない間 (reconnect 中: disconnected=false, open=false) は connect() を呼ばない。open に戻ったら相手探しが再開する
  await sub('(c)', async ({ page }) => {
    await netJoinReady(page, { reconnect: 'inflight', inflightMs: 3000, peerUnavailableMs: 300 });
    await sleep(1500);   // 参加直後の相手探しを一巡させる
    await page.evaluate(() => { window.__fakePeer.instances[0]._lose(); window.__qaRescan = setInterval(() => { try { window.__drone.netRescan(); } catch (e) { /* ignore */ } }, 400); });   // 切れている間も相手探しの要求 (netRescan) を出し続ける
    await sleep(8000);
    const st1 = await fakeState(page);
    const cut = st1.connects.length;
    const bad = st1.connects.filter((c) => c.open === false);
    res.metrics.c_connectCalls = cut; res.metrics.c_connectWhileNotOpen = bad.length; res.metrics.c_reconnects = st1.reconnects.length;
    res.notes.push(`(c) 切断〜再接続中 8秒: connect() 計 ${cut}回 (うちシグナリング未 open 中 ${bad.length}回) / reconnect() ${st1.reconnects.length}回`);
    if (!st1.reconnects.length) res.failures.push('(c) reconnect() が一度も呼ばれない (テスト不成立)');
    if (bad.length) res.failures.push(`(c) シグナリングが open でない (reconnect 中) のに connect() を ${bad.length}回呼んだ (disconnected=${bad[0].disconnected}, open=${bad[0].open})`);
    // 回復: 再接続が成功 (open) したら connect() が再開する
    const n0 = st1.connects.length;
    await page.evaluate(() => { window.__fakeCfg.reconnect = 'ok'; });
    const back = await page.waitForFunction((n) => { const p = window.__drone.net.peer; return p && p.open && window.__fakePeer.connectCalls.length > n; }, n0, { polling: 100, timeout: 12000 }).then(() => true, () => false);
    const st2 = await fakeState(page);
    await page.evaluate(() => clearInterval(window.__qaRescan));
    const after = st2.connects.slice(n0);
    res.notes.push(`(c) open に戻した後: status=${st2.status} 追加の connect() ${after.length}回 (うち open=false ${after.filter((c) => !c.open).length})`);
    if (!back) res.failures.push(`(c) シグナリングが open に戻っても相手探し (connect()) が再開しない (status=${st2.status})`);
    if (after.some((c) => !c.open)) res.failures.push('(c) 回復後にも open でない時の connect() がある');
  });
  return finish(res);
}

// ---------------------------------------------------------------- overlay: 試験場の床の透明な重ね物の描く順
/** three r170 の透明パス: groupOrder → renderOrder → z (奥から手前)。groupOrder は直近の Group 祖先の renderOrder。ここでは (groupOrder, renderOrder) を比べる */
async function overlayRead(page) {
  return page.evaluate(() => {
    const d = window.__drone, T = d.THREE, found = {};
    d.scene.updateMatrixWorld(true);
    d.scene.traverse((o) => {
      if (!o.name) return;
      if (/^(ex|mrx)(Target|ShadowDot|ZonePen|ZoneFail|Casing|Outline|Paint|Labels)$/.test(o.name)) {
        let g = 0, p = o.parent; while (p) { if (p.isGroup) { g = p.renderOrder; break; } p = p.parent; }
        const m = Array.isArray(o.material) ? o.material[0] : o.material;
        found[o.name] = { ro: o.renderOrder, g, transparent: !!(m && m.transparent), depthWrite: m ? m.depthWrite : null, depthTest: m ? m.depthTest : null, visible: o.visible };
      }
    });
    // 機体の影 (ブロブ): __drone.shadow 相当 (index.html の shadow) — 名前が無いので、公開されていれば参照する
    const sh = d.shadow || null;
    const shadow = sh ? { ro: sh.renderOrder, visible: sh.visible, transparent: !!(sh.material && sh.material.transparent) } : null;
    return { found, shadow, world: d.world.id };
  });
}
function overlayJudge(res, tag, r, pairs) {
  const F = r.found;
  for (const [hi, lows] of pairs) {
    for (const lo of lows) {
      const a = F[hi], b = F[lo];
      if (!a || !b) { res.failures.push(`${tag}: ${!a ? hi : lo} がシーンに無い (テスト不成立)`); continue; }
      const ka = [a.g, a.ro], kb = [b.g, b.ro];
      const later = ka[0] !== kb[0] ? ka[0] > kb[0] : ka[1] > kb[1];   // hi が lo より「後」に描かれるか
      const tie = ka[0] === kb[0] && ka[1] === kb[1];
      const line = `${tag}: ${hi}(group=${a.g},renderOrder=${a.ro}) は ${lo}(group=${b.g},renderOrder=${b.ro}) より${later ? '後 (OK)' : tie ? '同順位 (奥行き順になり不定)' : '前 (NG)'}に描かれる`;
      res.notes.push(line);
      if (!later) res.failures.push(`${line}: 本来 ${lo} < ${hi} の順に重ねるべき`);
    }
  }
}
async function overlay(ctx) {
  const res = newResult();
  // 層: 区画の塗り < 線の縁取り < 線 < 床の文字 < 外枠 < 補助 (目標の輪・影の点)
  for (const [mode, world, pairs] of [
    ['exam', 2, [['exTarget', ['exZonePen', 'exZoneFail']], ['exShadowDot', ['exZonePen', 'exZoneFail']]]],
    ['mrexam', 3, [['mrxCasing', ['mrxZonePen', 'mrxZoneFail']], ['mrxOutline', ['mrxCasing', 'mrxZonePen', 'mrxZoneFail']], ['mrxTarget', ['mrxZonePen', 'mrxZoneFail', 'mrxCasing', 'mrxOutline']], ['mrxShadowDot', ['mrxZonePen', 'mrxZoneFail', 'mrxCasing', 'mrxOutline']]]],
  ]) {
    await withPage(ctx, res, openApp, async ({ page }) => {
      await startViaUi(page, mode);
      await waitReady(page, world).catch((e) => { throw new Error(`ワールド ${world} に入れない: ${firstLine(e)}`); });
      await waitFrames(page, 20);
      const r = await overlayRead(page);
      res.metrics[`${mode}_orders`] = Object.entries(r.found).map(([k, v]) => `${k}=${v.g}/${v.ro}`).join(' ');
      overlayJudge(res, `${MODES[mode].label}`, r, pairs);
      if (r.shadow) {
        const zones = ['exZonePen', 'exZoneFail', 'mrxZonePen', 'mrxZoneFail'].map((k) => r.found[k]).filter(Boolean);
        const notAfter = zones.filter((z) => !(r.shadow.ro > z.ro));
        res.notes.push(`注 (${MODES[mode].label}) 機体のブロブ影 (__drone.shadow): renderOrder=${r.shadow.ro} 表示=${r.shadow.visible} 透明=${r.shadow.transparent} / 区画の塗り ${zones.map((z) => z.ro).join(',')}${notAfter.length ? ' → 区画の塗りより後ではない (同順位は奥行き順、前なら塗りの下に隠れる)' : ''}`);
      } else res.notes.push(`注 (${MODES[mode].label}) __drone.shadow が公開されていない`);
    });
  }
  return finish(res);
}

// ---------------------------------------------------------------- 共通 (v1.6 回帰): ボタン・ワールド切替・非同期の起動
const pressBtn = async (page, hand, id) => { await page.evaluate(([h, i]) => window.__xrdev.controllers[h].updateButtonValue(i, 1), [hand, id]); await waitFrames(page, 4); await page.evaluate(([h, i]) => window.__xrdev.controllers[h].updateButtonValue(i, 0), [hand, id]); await waitFrames(page, 4); };
async function switchWorld(page, id, timeout = 60000) {
  const ok = await page.evaluate((w) => window.__drone.vrRequestWorld(w), id);
  if (!ok) throw new Error(`vrRequestWorld(${id}) が受け付けられない`);
  await page.waitForFunction((w) => { const d = window.__drone; return d.world.id === w && d.fade.phase === 0; }, id, { polling: 100, timeout });
}
const trapRejections = (page) => page.evaluate(() => { window.__unh = []; window.addEventListener('unhandledrejection', (e) => window.__unh.push(String(e.reason && e.reason.message || e.reason).slice(0, 120))); });

// ---------------------------------------------------------------- xrvis: XRセッションの可視状態 (システムメニュー = visible-blurred / ヘッドセットを外す = hidden)
async function xrvis(ctx) {
  const res = newResult();
  const setVis = (page, v) => page.evaluate((x) => window.__xrdev.updateVisibilityState(x), v);
  const sessVis = (page) => page.evaluate(() => window.__qaSession && window.__qaSession.visibilityState);
  // (a) 手動モードで着陸中に visible-blurred: モード・状態・シミュレーション時間が変わらない
  await withPage(ctx, res, openApp, async ({ page }) => {
    await startViaUi(page, 'mr'); await waitReady(page, 0); await waitFrames(page, 20);
    const st = () => page.evaluate(() => { const d = window.__drone; return { mode: d.sim.mode, state: d.sim.state, t: d.sim.t, y: d.pos.y }; });
    const s0 = await st();
    if (s0.mode !== 1) { await pressBtn(page, 'right', 'a-button'); }
    const s1 = await st();
    res.notes.push(`(a) 開始: mode ${s0.mode} → A後 ${s1.mode} state=${s1.state}`);
    if (s1.mode !== 1 || s1.state !== 0) { res.failures.push(`(a) テスト不成立: 手動・着陸中にできない (mode=${s1.mode} state=${s1.state})`); return; }
    await setVis(page, 'visible-blurred');
    const applied = await page.waitForFunction(() => window.__qaSession.visibilityState === 'visible-blurred', null, { polling: 50, timeout: 5000 }).then(() => true, () => false);
    if (!applied) { res.failures.push('(a) テスト不成立: visible-blurred がセッションに反映されない (iwer がフレームを出さない?)'); return; }
    const f0 = await page.evaluate(() => window.__qaPerf.frames), sA = await st();
    await sleep(6000);
    const f1 = await page.evaluate(() => window.__qaPerf.frames), sB = await st();
    res.metrics.a_framesWhileBlurred = f1 - f0; res.metrics.a_simTAdvance = round(sB.t - sA.t, 4);
    res.notes.push(`(a) visible-blurred の6秒間: XRフレーム ${f1 - f0} / sim.t +${(sB.t - sA.t).toFixed(3)}s / mode=${sB.mode} state=${sB.state}`);
    if (f1 - f0 < 3) res.notes.push('(a) 注: blurred 中の XRフレームがほとんど来ない (iwer が間引く)。判定は弱い');
    if (sB.mode !== 1) res.failures.push(`(a) visible-blurred 中にモードが変わった (手動 → ${sB.mode})`);
    if (sB.state !== 0) res.failures.push(`(a) visible-blurred 中に状態が変わった (着陸 → ${sB.state}): 自動離陸した`);
    if (sB.t - sA.t > 0.1) res.failures.push(`(a) visible-blurred 中もシミュレーションが進んだ (sim.t +${(sB.t - sA.t).toFixed(2)}s / ${f1 - f0}フレーム): 停止していない`);
    await setVis(page, 'visible');
    await page.waitForFunction(() => window.__qaSession.visibilityState === 'visible', null, { polling: 50, timeout: 5000 }).catch(() => {});
    await waitFrames(page, 30);
    const sC = await st();
    res.notes.push(`(a) visible に戻した後: mode=${sC.mode} state=${sC.state} sim.t +${(sC.t - sB.t).toFixed(2)}s`);
    if (sC.mode !== 1) res.failures.push(`(a) visible に戻ったらモードが変わった (手動 → ${sC.mode})`);
    if (sC.state !== 0) res.failures.push(`(a) visible に戻ったら状態が変わった (着陸 → ${sC.state}): ボタンの誤発火・自動離陸`);
    if (!(sC.t > sB.t)) res.failures.push('(a) visible に戻ってもシミュレーションが再開しない');
  });
  // (b) hidden で音が止まり (suspended)、visible で戻る (running)
  await withPage(ctx, res, openApp, async ({ page }) => {
    await trapRejections(page);
    await startViaUi(page, 'mr'); await waitReady(page, 0); await waitFrames(page, 20);
    const as = () => page.evaluate(() => (window.__drone.audio.ctx ? window.__drone.audio.ctx.state : 'none'));
    const a0 = await as();
    res.notes.push(`(b) 開始直後の audio.ctx.state=${a0}`);
    if (a0 === 'none') { res.failures.push('(b) テスト不成立: audio.ctx が無い'); return; }
    if (a0 !== 'running') await page.waitForFunction(() => window.__drone.audio.ctx.state === 'running', null, { polling: 100, timeout: 3000 }).catch(() => {});
    const a1 = await as();
    await setVis(page, 'hidden');
    const applied = await page.waitForFunction(() => window.__qaSession.visibilityState === 'hidden', null, { polling: 50, timeout: 5000 }).then(() => true, () => false);
    await sleep(1000);
    const a2 = await as();
    res.notes.push(`(b) hidden 反映=${applied} → 1秒後 audio.ctx.state=${a2} (直前 ${a1})`);
    if (!applied) res.failures.push('(b) テスト不成立: hidden がセッションに反映されない');
    else if (a2 !== 'suspended') res.failures.push(`(b) hidden にしても audio.ctx.state=${a2} (期待 suspended)`);
    await setVis(page, 'visible');
    const back = await page.waitForFunction(() => window.__drone.audio.ctx.state === 'running', null, { polling: 100, timeout: 1500 }).then(() => true, () => false);
    const a3 = await as();
    res.notes.push(`(b) visible に戻して audio.ctx.state=${a3}`);
    if (!back && applied) res.failures.push(`(b) visible に戻しても 1秒以内に running にならない (${a3})`);
    const unh = await page.evaluate(() => window.__unh);
    if (unh.length) res.failures.push(`(b) unhandledrejection ${unh.length}件: ${unh[0]}`);
  });
  return finish(res);
}

// ---------------------------------------------------------------- onepass: 透明+両面の2パス描画 (毎描画 material.needsUpdate=true → プログラムの再解決)
const SCAN_TWO_PASS = () => {
  const d = window.__drone, T = d.THREE, out = [];
  d.scene.updateMatrixWorld(true);
  const vis = (o) => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  d.scene.traverse((o) => {
    if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite) || !vis(o)) return;
    for (const m of (Array.isArray(o.material) ? o.material : [o.material])) {
      if (m && m.transparent && m.side === T.DoubleSide && !m.forceSinglePass) out.push(`${o.name || o.type}${o.parent && o.parent.name ? '@' + o.parent.name : ''}(${m.type}${m.name ? ':' + m.name : ''})`);
    }
  });
  return out;
};
async function onepass(ctx) {
  const res = newResult();
  const scanIn = async (page, tag) => {
    const list = await page.evaluate(SCAN_TWO_PASS);
    const uniq = [...new Set(list)];
    res.metrics[`${tag}_twoPassMeshes`] = list.length;
    res.notes.push(`${tag}: 透明+両面+forceSinglePass 無し の表示中メッシュ ${list.length}個${uniq.length ? ': ' + uniq.slice(0, 12).join(', ') + (uniq.length > 12 ? ' …' : '') : ''}`);
    if (list.length) res.failures.push(`${tag}: 透明+両面で forceSinglePass が無い表示中のメッシュ ${list.length}個 (毎描画 2パス + needsUpdate): ${uniq.slice(0, 8).join(', ')}`);
  };
  await withPage(ctx, res, openApp, async ({ page }) => {
    await startViaUi(page, 'mr'); await waitReady(page, 0); await waitFrames(page, 30);
    await scanIn(page, 'MR(着陸中)');
    await pressBtn(page, 'right', 'b-button');
    await page.waitForFunction(() => window.__drone.sim.state === 2, null, { polling: 100, timeout: 90000 }).catch(() => {});
    await waitFrames(page, 30);   // 暖機 (材質のコンパイル)
    await page.evaluate(() => {
      const proto = window.__drone.THREE.Material.prototype, desc = Object.getOwnPropertyDescriptor(proto, 'needsUpdate');
      window.__nu = { n: 0, by: {} };
      Object.defineProperty(proto, 'needsUpdate', { configurable: true, enumerable: desc.enumerable, get: desc.get, set(v) { if (v === true) { window.__nu.n++; const k = this.type + (this.name ? ':' + this.name : '') + (this.side === 2 ? '/double' : '') + (this.transparent ? '/transp' : ''); window.__nu.by[k] = (window.__nu.by[k] || 0) + 1; } return desc.set.call(this, v); } });
    });
    const f0 = await page.evaluate(() => window.__qaPerf.frames);
    await waitFrames(page, 120);
    const r = await page.evaluate(() => ({ n: window.__nu.n, by: window.__nu.by, f: window.__qaPerf.frames, state: window.__drone.sim.state }));
    const per = r.n / Math.max(1, r.f - f0);
    res.metrics.needsUpdateBumps = r.n; res.metrics.needsUpdatePerFrame = round(per, 3);
    const top = Object.entries(r.by).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, v]) => `${k}×${v}`).join(', ');
    res.notes.push(`MR飛行 ${r.f - f0}フレーム (state=${r.state}): material.needsUpdate=true ${r.n}回 (${per.toFixed(2)}/フレーム) ${top}`);
    if (r.state !== 2) res.notes.push('注: 計測中に飛行状態でなかった');
    if (per > 0.5) res.failures.push(`MR飛行中に material.needsUpdate=true が毎フレーム ${per.toFixed(2)}回 (${r.n}回/${r.f - f0}フレーム): ${top}`);
    await scanIn(page, 'MR(飛行中)');
  });
  for (const [mode, w, label] of [['nature', 1, '自然VR'], ['exam', 2, '試験場VR']]) {
    await withPage(ctx, res, openApp, async ({ page }) => {
      await startViaUi(page, mode); await waitReady(page, w); await waitFrames(page, 40);
      await scanIn(page, label);
    });
  }
  return finish(res);
}

// ---------------------------------------------------------------- natfx: 自然の見た目の更新 (natFrameBody) が止まっても写真素材の GPU 転送 (vrPhotoPump) は止めない
/** assets/ の取得を ms 遅らせる (指定 pattern のファイルだけ。省略で全部) */
async function delayAssets(page, ms, re) {
  await page.route(/\/assets\//, async (rt) => {
    if (re && !re.test(rt.request().url())) return rt.continue();
    await sleep(ms); try { await rt.continue(); } catch (e) { /* ページが閉じた */ }
  });
}
async function openDelayed(ctx, ms, re) {
  const q = await newQaPage(ctx.browser, ctx.injectPath, ctx.track);
  await delayAssets(q.page, ms, re);
  await q.page.goto(`${ctx.baseUrl}/index.html?debug`, { waitUntil: 'load' });
  await q.page.waitForFunction(() => !!document.querySelector('#modeGrid .mode') && !!window.__drone, null, { timeout: 30000 });
  return q;
}
async function natfx(ctx) {
  const res = newResult();
  await withPage(ctx, res, (c) => openDelayed(c, 9000), async ({ page }) => {
    await startViaUi(page, 'mr'); await waitReady(page, 0); await waitFrames(page, 20);
    await switchWorld(page, 1, 90000);
    const pre = await page.evaluate(() => { const d = window.__drone; d.nat.fxOff = true; d.nat.fxErr = 'qa: 想定の例外'; return { q: d.vrPhoto.queue.length, line: d.vrPhotoLine(), mask: d.vrPhotoMask(), ok: { ...d.vrPhoto.ok } }; });
    res.notes.push(`自然に入った直後 (fxOff=true にした): 転送待ち ${pre.q} / ${pre.line} / mask=${pre.mask}`);
    if (pre.mask === 15) res.notes.push('注: 既に写真が全部適用済み (素材の遅延が効いていない) — テストは弱い');
    const ok = await page.waitForFunction(() => { const l = window.__drone.vrPhotoLine(); return window.__drone.vrPhotoMask() === 15 && !/…|✗|×/.test(l); }, null, { polling: 200, timeout: 30000 }).then(() => true, () => false);
    const post = await page.evaluate(() => { const d = window.__drone; return { q: d.vrPhoto.queue.length, line: d.vrPhotoLine(), mask: d.vrPhotoMask(), fxOff: d.nat.fxOff, failed: { ...d.vrPhoto.failed } }; });
    res.metrics.natfx_photoLine = post.line; res.metrics.natfx_queueLeft = post.q;
    res.notes.push(`fxOff 中の写真: ${post.line} / mask=${post.mask} / 転送待ち残り ${post.q} / fxOff=${post.fxOff}`);
    if (!ok) res.failures.push(`natFrame の見た目の更新が止まる (nat.fxOff=true) と写真素材の GPU 転送も止まる: 30秒後も ${post.line} (mask=${post.mask}, 転送待ち ${post.q})`);
    // 再入場で fxOff が戻るか
    await switchWorld(page, 0, 60000);
    const mid = await page.evaluate(() => window.__drone.nat.fxOff);
    await switchWorld(page, 1, 60000);
    const re = await page.evaluate(() => ({ fxOff: window.__drone.nat.fxOff, err: window.__drone.nat.fxErr }));
    res.notes.push(`自然を出て (fxOff=${mid}) 再入場: fxOff=${re.fxOff} fxErr=${JSON.stringify(re.err)}`);
    if (re.fxOff) res.failures.push('natEnter (自然への再入場) で nat.fxOff が false に戻らない: 一度の例外で以後ずっと見た目の更新が止まる');
  }, { allowBlocked: false });
  return finish(res);
}

// ---------------------------------------------------------------- natenter: 自然への初回入場で、低ポリの木・雲・グラデーションの空が見えない
async function natenterRun(ctx, res, tag, open) {
  await withPage(ctx, res, open, async ({ page }) => {
    await startViaUi(page, 'mr'); await waitReady(page, 0); await waitFrames(page, 30);
    await page.evaluate(() => {
      window.__rec = [];
      window.__qaAfterXrFrame = () => { const d = window.__drone; window.__rec.push({ t: performance.now(), w: d.world.id, a: d.fade.a, ph: d.fade.phase, m: d.vrPhotoMask(), ok: d.vrw.ph ? 1 : 0 }); };
    });
    const t0 = await page.evaluate(() => { window.__rec.length = 0; const t = performance.now(); window.__drone.vrRequestWorld(1); return t; });
    const done = await page.waitForFunction(() => { const d = window.__drone; return d.world.id === 1 && d.fade.phase === 0; }, null, { polling: 100, timeout: 60000 }).then(() => true, () => false);
    await waitFrames(page, 5);
    const rec = await page.evaluate(() => window.__rec);
    const iBlack = rec.findIndex((r) => r.a >= 1);
    const iShow = rec.findIndex((r) => r.w === 1 && r.a < 1);
    if (!done || iBlack < 0 || iShow < 0) { res.failures.push(`${tag}: テスト不成立 (done=${done} 暗転=${iBlack} 明転=${iShow} / ${rec.length}フレーム)`); return; }
    const black = rec[iShow].t - rec[iBlack].t, show = rec[iShow];
    const maskAt = show.m;
    res.metrics[`${tag}_blackMs`] = Math.round(black); res.metrics[`${tag}_maskAtReveal`] = maskAt; res.metrics[`${tag}_fromRequestMs`] = Math.round(show.t - t0);
    // 明転後に写真が適用されるまで
    const later = await page.waitForFunction(() => window.__drone.vrPhotoMask() === 15, null, { polling: 200, timeout: 40000 }).then(() => true, () => false);
    res.notes.push(`${tag}: 完全な暗転 ${Math.round(black)}ms (要求から明転の最初のフレームまで ${Math.round(show.t - t0)}ms) / 明転の最初のフレームの写真 mask=${maskAt} (15=全部) / その後 全部適用=${later}`);
    return { black, maskAt, later };
  });
}
async function natenter(ctx) {
  const res = newResult();
  // 1) 通常
  await natenterRun(ctx, res, '通常', openApp);
  const b1 = res.metrics['通常_blackMs'], m1 = res.metrics['通常_maskAtReveal'];
  if (m1 != null && m1 !== 15) res.failures.push(`通常: 自然に入って暗転が明けた最初のフレームで写真が全部は適用されていない (mask=${m1}, 15 が全部): 低ポリの木・雲・グラデーションの空が一瞬見える`);
  if (b1 != null && b1 > 4500) res.failures.push(`通常: 完全な暗転が長すぎる (${b1}ms > 4500ms)`);
  // 2) 空の写真が 8 秒遅れる: 暗転はタイムアウトで終わる (4.5 秒以内)、写真は後から適用
  await natenterRun(ctx, res, '空8秒遅れ', (c) => openDelayed(c, 8000, /sky_land_4096/));
  const b2 = res.metrics['空8秒遅れ_blackMs'];
  if (b2 != null && b2 > 4500) res.failures.push(`空の写真が遅れた時: 暗転が 4.5 秒で打ち切られない (${b2}ms)`);
  if (b2 != null && res.notes.some((n) => /空8秒遅れ.*全部適用=false/.test(n))) res.failures.push('空の写真が遅れた時: 遅れて届いても適用されない');
  return finish(res);
}

// ---------------------------------------------------------------- v1.7 の新機能 (風「強」・再生パネルのスティック・PCのゲームパッド)
// 旧版 (--ref) に機能が無ければ、そのシナリオは失敗にせずスキップする (res.skipped。run.mjs は SKIP と表示)。機能の有無は __drone から調べる (なるべく版の番号に頼らない)。
// 現在の版 (cur) で機能が見つからない時はスキップにせず失敗にする (公開名の変更・機能の削除を見逃さない)
function skipScenario(ctx, res, why) {
  res.missing = true;
  if (ctx.key === 'ref') { res.skipped = true; res.notes.push(`スキップ: ${why}`); }
  else res.failures.push(`機能が見つからない: ${why} (現在の版では失敗にする)`);
}
async function v17Features(page) {
  return page.evaluate(() => {
    const d = window.__drone, ver = (document.getElementById('ver') || {}).textContent || '';
    const m = /v(\d+)\.(\d+)/.exec(ver), num = m ? +m[1] * 100 + +m[2] : 0;
    return {
      ver, num,
      wind3: !!(d && d.C && d.C.EX_WIND && d.C.EX_WIND.length >= 4),
      pad: !!(d && typeof d.padAxes === 'function' && typeof d.padParseAxes === 'function' && d.pad),
      gauge: num >= 107,   // rpStickXY / rpPanelDraw は公開されていないので、版の番号 (v1.7 以降) で判断する
    };
  });
}
async function openWith(ctx, query) {
  const q = await openPage(ctx, query);
  await q.page.waitForFunction(() => !!window.__drone, null, { timeout: 30000 });
  return q;
}
/** xr-inject の固定時計を今から使う (XRフレームごとに stepMs ずつ進める)。50ms = アプリの dt の上限 (0.05s) なので、シミュレーションが最も速く進む */
const qaFixedClock = (page, stepMs) => page.evaluate((s) => { Object.assign(window.__qaClock, { on: true, t: performance.now(), step: s }); }, stepMs);
async function simWait(page, sec, timeout = 180000) {
  const t0 = await page.evaluate(() => window.__drone.sim.t);
  await page.waitForFunction(([a, d]) => window.__drone.sim.t >= a + d, [t0, sec], { polling: 50, timeout });
}
const stickXr = (page, hand, x, y) => page.evaluate(([h, a, b]) => window.__xrdev.controllers[h].updateAxes('thumbstick', a, b), [hand, x, y]);

/** 試験場: 1P (ピルエットホバリング) のお手本を最後まで飛ばす。XRフレームごとに 位置の NaN・不合格区画・区間ごとの H からの最大距離・風速 を記録 */
const EX_P = 4;   // EX_ITEMS[4] = 1P (一等 ピルエットホバリング: 約 45 秒で終わる最短の科目。不合格区画は H から半径 2.5 m と最も狭い)
async function exDemoRun(page, capSimSec = 150) {
  await page.evaluate(() => {
    const d = window.__drone, L = d.EX_COURSES[d.EX_ITEMS[d.ex.item].course];
    const w = window.__qaDemo = { n: 0, air: 0, nan: 0, nanAt: null, z1: 0, z2: 0, firstZ2: null, maxR: {}, maxAlt: 0, wmax: 0, wsum: 0, steps: [] };
    window.__qaAfterXrFrame = () => {
      const p = d.pos; w.n++;
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) { if (!w.nan++) w.nanAt = { t: d.sim.t, k: d.ex.step ? d.ex.step.k : '-' }; return; }
      w.wsum += d.ex.wspd; if (d.ex.wspd > w.wmax) w.wmax = d.ex.wspd;
      if (d.sim.state === 0) return;   // 着陸中 (ST_LANDED) は数えない
      w.air++;
      const lx = d.cm.x - d.ex.ox, lz = d.cm.z - d.ex.oz, r = Math.hypot(lx, lz), k = d.ex.step ? d.ex.step.k : '-';
      if (w.maxR[k] === undefined || r > w.maxR[k]) w.maxR[k] = r;
      if (d.cm.y > w.maxAlt) w.maxAlt = d.cm.y;
      const z = d.exZoneRaw(L, lx, lz, false);
      if (z === 2) { if (!w.z2++) w.firstZ2 = { k, lx: +lx.toFixed(2), lz: +lz.toFixed(2), t: +d.ex.t.toFixed(1) }; } else if (z === 1) w.z1++;
      if (w.steps[w.steps.length - 1] !== k) w.steps.push(k);
    };
  });
  const st = await page.evaluate(() => { const d = window.__drone; d.exDemoToggle(); return { mode: d.sim.mode, demo: d.ex.demo, armed: d.ex.armed, t: d.sim.t }; });
  if (st.mode !== 0 || !st.demo || !st.armed) throw new Error(`お手本飛行を開始できない (exDemoToggle 後 mode=${st.mode} (0=AUTO) demo=${st.demo} armed=${st.armed})`);
  const done = await page.waitForFunction(([t0, cap]) => { const d = window.__drone; return (d.ex.res !== 0 && !d.ex.armed && d.sim.state === 0) || d.sim.t > t0 + cap; }, [st.t, capSimSec], { polling: 250, timeout: 240000 }).then(() => true, () => false);
  const r = await page.evaluate(() => {
    const d = window.__drone, e = d.ex;
    window.__qaAfterXrFrame = null;
    return { w: window.__qaDemo, res: e.res, failWhy: e.failWhy, endT: e.endT, simT: d.sim.t, state: d.sim.state, armed: e.armed, judgeErr: e.judgeErr, judgeLast: e.judgeLast,
      faults: e.faults.map((f) => `${f.fail ? '不' : '-' + f.pts} ${f.name}${f.why ? '(' + f.why + ')' : ''} @${f.leg} ${f.t}s`) };
  });
  r.done = done && r.res !== 0; r.simDur = r.simT - st.t;
  return r;
}

// ---------------------------------------------------------------- wind3:exam — 風「強」(4段階目) の URL・切替・試験場のお手本・位置安定のホバリング
async function wind3exam(ctx) {
  const res = newResult();
  return withPage(ctx, res, (c) => openWith(c, 'debug&wind=3'), async ({ page }) => {
    const f = await v17Features(page);
    if (!f.wind3) { skipScenario(ctx, res, `風「強」(C.EX_WIND の4段階目) が無い版 (${f.ver})`); return; }
    // (a) ?wind=3 と定数・exSetWind の範囲 (exWindLv は公開されていないので exSetWind の戻り値で見る)
    const a = await page.evaluate(() => {
      const d = window.__drone;
      const o = { wind: d.ex.wind, sel: document.getElementById('windsel').value, exw: d.C.EX_WIND.map((w) => [w[0], w[1]]), nat: Array.from(d.C.NAT_WIND_MEAN) };
      o.bad4 = d.exSetWind(4); o.badNeg = d.exSetWind(-1); o.badS = d.exSetWind('x'); o.after = d.ex.wind; o.s3 = d.exSetWind('3'); o.after3 = d.ex.wind;
      return o;
    });
    res.notes.push(`(a) ?wind=3: ex.wind=${a.wind} #windsel=${a.sel} / C.EX_WIND=${JSON.stringify(a.exw)} / C.NAT_WIND_MEAN=${JSON.stringify(a.nat)} / exSetWind(4)=${a.bad4} (-1)=${a.badNeg} ('x')=${a.badS} ('3')=${a.s3}`);
    if (a.wind !== 3) res.failures.push(`(a) ?wind=3 で開いても ex.wind=${a.wind} (期待 3): URL の風「強」が受け付けられない`);
    if (a.sel !== '3') res.failures.push(`(a) ?wind=3 で開始画面の風の選択 (#windsel) が "${a.sel}" (期待 "3"・強の option が無い?)`);
    if (a.exw.length !== 4 || a.exw[3][0] !== 2.0 || a.exw[3][1] !== 1.0) res.failures.push(`(a) C.EX_WIND の4段階目が [2.0, 1.0] ではない: ${JSON.stringify(a.exw)}`);
    if (JSON.stringify(a.nat) !== JSON.stringify([0, 1, 2.5, 4])) res.failures.push(`(a) C.NAT_WIND_MEAN が [0, 1, 2.5, 4.0] ではない: ${JSON.stringify(a.nat)}`);
    if (a.bad4 !== false || a.badNeg !== false || a.badS !== false || a.after !== 3) res.failures.push(`(a) exSetWind が範囲外を受け付けた: (4)=${a.bad4} (-1)=${a.badNeg} ('x')=${a.badS} → ex.wind=${a.after} (期待 false/false/false・3 のまま)`);
    if (a.s3 !== true || a.after3 !== 3) res.failures.push(`(a) exSetWind('3') が受け付けられない (戻り値 ${a.s3}, ex.wind=${a.after3})`);
    await startViaUi(page, 'exam');
    await waitReady(page, 2).catch((e) => { throw new Error(`試験場に入れない: ${firstLine(e)}`); });
    await waitFrames(page, 10);
    const w1 = await page.evaluate(() => window.__drone.ex.wind);
    res.metrics.windAfterStart = w1;
    if (w1 !== 3) res.failures.push(`(a) 開始後に ex.wind=${w1} (期待 3): セッション開始で風「強」が戻された`);

    // (b) exCycleWind: 3 → 0 → 1 → 2 → 3 (4段階で一周)、選んだ値は保存される
    const b = await page.evaluate(() => { const d = window.__drone, o = []; d.exSetWind(3, false); for (let i = 0; i < 4; i++) { d.exCycleWind(); o.push(d.ex.wind); } return { o, ls: localStorage.getItem('mrdrone.wind'), sel: document.getElementById('windsel').value }; });
    res.notes.push(`(b) exCycleWind ×4 (3 から): ${b.o.join(' → ')} / 保存 mrdrone.wind=${b.ls} / #windsel=${b.sel}`);
    if (JSON.stringify(b.o) !== JSON.stringify([0, 1, 2, 3])) res.failures.push(`(b) exCycleWind の順が違う: 3 から ${b.o.join(' → ')} (期待 0 → 1 → 2 → 3。3 の次は 0 に戻る)`);
    if (b.ls !== '3') res.failures.push(`(b) exCycleWind で選んだ風が保存されない (mrdrone.wind=${b.ls}, 期待 "3")`);

    // (c) 風「強」で 1P のお手本を最後まで: 不合格区画に出ない・NaN なし・ホバリング中は H の円 (半径 1 m) の中
    await page.evaluate((n) => window.__drone.exSetItem(n), EX_P);
    const it = await page.evaluate(() => ({ id: window.__drone.EX_ITEMS[window.__drone.ex.item].id, wind: window.__drone.ex.wind }));
    if (it.id !== '1P') throw new Error(`科目を 1P にできない (exSetItem(${EX_P}) 後 ${it.id})`);
    await qaFixedClock(page, 50);
    const r = await exDemoRun(page);
    const W = r.w, mr = (k) => (W.maxR[k] == null ? null : round(W.maxR[k], 3));
    Object.assign(res.metrics, { demoDone: r.done, demoRes: r.res, demoSimSec: round(r.simDur, 1), demoHoverMaxR: mr('hover'), demoPirMaxR: mr('pir'), demoLandMaxR: mr('land'), demoMaxAlt: round(W.maxAlt, 2), demoZone1Frames: W.z1, demoZone2Frames: W.z2, demoWindMax: round(W.wmax, 2), demoWindMean: round(W.wsum / Math.max(1, W.n - W.nan), 2), demoFaults: r.faults.length });
    res.notes.push(`(c) お手本 1P・風 強: 結果 res=${r.res} (3=お手本) ${r.failWhy || ''} / sim ${r.simDur.toFixed(1)}s (試行 ${round(r.endT, 1)}s) / 区間 ${W.steps.join('→')} / H からの最大距離 [m] ${Object.entries(W.maxR).map(([k, v]) => `${k}=${v.toFixed(2)}`).join(' ')} / 最高 ${W.maxAlt.toFixed(2)}m / 減点区画 ${W.z1}・不合格区画 ${W.z2} フレーム (飛行中 ${W.air}/${W.n}) / 風速 最大 ${W.wmax.toFixed(2)} 平均 ${res.metrics.demoWindMean} m/s`);
    res.notes.push(`(c) 許容 (調整用): ホバリング区間の H からの距離 ≤ 1.0 m (H の円) / 不合格区画 (半径 2.5 m の外) 0 フレーム / 最大風速 ≥ 1.5 m/s (強 = 平均 2.0 ± 1.0)`);
    if (r.faults.length) res.notes.push(`(c) ⚠ お手本に減点 ${r.faults.length}件 (判定はしない): ${r.faults.slice(0, 6).join(' / ')}`);
    if (!r.done) res.failures.push(`(c) お手本 (1P・風 強) が sim ${r.simDur.toFixed(0)} 秒で終わらない (res=${r.res} state=${r.state} armed=${r.armed} 区間 ${W.steps.join('→')})`);
    else if (r.res !== 3) res.failures.push(`(c) お手本の結果が「お手本」(res=3) ではない: res=${r.res} ${r.failWhy} (2=不合格: 強風でお手本が不合格になった)`);
    if (W.nan) res.failures.push(`(c) 位置が NaN になった (${W.nan} フレーム。最初 sim.t=${W.nanAt.t.toFixed(2)}s 区間 ${W.nanAt.k})`);
    if (W.z2) res.failures.push(`(c) お手本が不合格区画 (H から 2.5 m の外) に出た: ${W.z2} フレーム。最初 ${JSON.stringify(W.firstZ2)}`);
    if (W.maxR.hover == null) res.failures.push(`(c) ホバリング区間 (step.k=hover) を通らなかった (区間 ${W.steps.join('→')})`);
    else if (W.maxR.hover > 1.0) res.failures.push(`(c) 風 強のホバリングで H から ${W.maxR.hover.toFixed(2)} m 流された (許容 1.0 m = H の円)`);
    if (r.judgeErr) res.failures.push(`(c) 判定の例外 (ex.judgeErr=${r.judgeErr}): ${r.judgeLast}`);
    if (!(W.wmax >= 1.5)) res.failures.push(`(c) 風速の最大が ${W.wmax.toFixed(2)} m/s: 風「強」(平均 2.0 m/s) が効いていない`);

    // (c2) フリー練習 (位置安定 ON) を手動で浮上 → 2 m で手を離して 8 秒ホバリング: H 付近に留まる
    await page.evaluate((n) => { const d = window.__drone; d.exDemoStop(); d.exSetItem(n); }, 6);
    const fr = await page.evaluate(() => ({ free: window.__drone.ex.free, hold: window.__drone.ex.hold, mode: window.__drone.sim.mode }));
    if (!fr.free || !fr.hold || fr.mode !== 1) throw new Error(`フリー練習 (位置安定 ON・手動) にできない: free=${fr.free} hold=${fr.hold} mode=${fr.mode}`);
    await pressBtn(page, 'right', 'b-button');
    const armed = await page.waitForFunction(() => window.__drone.ex.armed && window.__drone.sim.spool >= 0.95, null, { polling: 50, timeout: 60000 }).then(() => true, () => false);
    if (!armed) throw new Error('フリー練習: B でモーターが始動しない (ex.armed / sim.spool)');
    await stickXr(page, 'left', 0, -1);
    const up = await page.waitForFunction(() => { const d = window.__drone; return d.sim.state === 2 && d.pos.y - d.sim.groundY >= 2.0; }, null, { polling: 50, timeout: 90000 }).then(() => true, () => false);
    await stickXr(page, 'left', 0, 0);
    if (!up) throw new Error('フリー練習: 左スティック上で 2 m まで浮上しない');
    await simWait(page, 1.5);
    await page.evaluate(() => {
      const d = window.__drone, h = window.__qaHov = { ax: d.pos.x, az: d.pos.z, ay: d.pos.y, max: 0, dyMax: 0, n: 0, nan: 0, wsum: 0 };
      window.__qaAfterXrFrame = () => { const p = d.pos; if (!Number.isFinite(p.x + p.y + p.z)) { h.nan++; return; } h.n++; const r = Math.hypot(p.x - h.ax, p.z - h.az); if (r > h.max) h.max = r; const dy = Math.abs(p.y - h.ay); if (dy > h.dyMax) h.dyMax = dy; h.wsum += d.ex.wspd; };
    });
    await simWait(page, 8);
    const h = await page.evaluate(() => { window.__qaAfterXrFrame = null; return { ...window.__qaHov, state: window.__drone.sim.state }; });
    Object.assign(res.metrics, { freeHoverMaxM: round(h.max, 3), freeHoverDyMaxM: round(h.dyMax, 3), freeHoverWindMean: round(h.wsum / Math.max(1, h.n), 2) });
    res.notes.push(`(c2) フリー練習・位置安定 ON・風 強で 8 秒ホバリング (高さ ${h.ay.toFixed(2)} m): 水平のずれ 最大 ${h.max.toFixed(3)} m / 高さのずれ 最大 ${h.dyMax.toFixed(3)} m / 風速 平均 ${res.metrics.freeHoverWindMean} m/s (許容: 水平 ≤ 1.0 m・高さ ≤ 0.5 m)`);
    if (h.nan) res.failures.push(`(c2) フリー練習のホバリングで位置が NaN (${h.nan} フレーム)`);
    if (h.state !== 2) res.failures.push(`(c2) ホバリング中に飛行状態でなくなった (state=${h.state})`);
    if (h.max > 1.0) res.failures.push(`(c2) 位置安定 ON・風 強の 8 秒ホバリングで水平に ${h.max.toFixed(2)} m 流された (許容 1.0 m)`);
    if (h.dyMax > 0.5) res.failures.push(`(c2) 位置安定 ON・風 強の 8 秒ホバリングで高さが ${h.dyMax.toFixed(2)} m ずれた (許容 0.5 m)`);
  });
}

// ---------------------------------------------------------------- wind3:nature — 自然の風「強」: 位置安定 ON で 3 m と 70 m のホバリングの流され方、natCycleWind の一周
async function wind3nature(ctx) {
  const res = newResult();
  const LOW_MAX = 1.5, HIGH_MAX = 10;   // 許容 [m] (保守的。実測は note に出すので、それを見て詰める)
  return withPage(ctx, res, (c) => openWith(c, 'debug&wind=3'), async ({ page }) => {
    const f = await v17Features(page);
    if (!f.wind3) { skipScenario(ctx, res, `風「強」(C.EX_WIND の4段階目) が無い版 (${f.ver})`); return; }
    await page.evaluate(() => { try { window.__drone.natSetSeed(12345); } catch (e) { /* ignore */ } });
    await startViaUi(page, 'nature');
    await waitReady(page, 1).catch((e) => { throw new Error(`自然に入れない: ${firstLine(e)}`); });
    const s0 = await page.evaluate(() => { const d = window.__drone; return { wind: d.ex.wind, hold: d.nat.hold, mean: d.C.NAT_WIND_MEAN[d.ex.wind] }; });
    res.notes.push(`自然 開始: ex.wind=${s0.wind} (地上の平均 ${s0.mean} m/s) 位置安定=${s0.hold}`);
    if (s0.wind !== 3) res.failures.push(`?wind=3 で自然に入っても ex.wind=${s0.wind} (期待 3)`);
    if (!s0.hold) res.failures.push('自然に入っても位置安定 (nat.hold) が ON でない');
    await qaFixedClock(page, 50);
    await page.evaluate(() => {
      const d = window.__drone, W = window.__qaNat = { nan: 0, seg: null, segs: {} };
      window.__qaNatSeg = (name) => { const p = d.pos; W.seg = W.segs[name] = { ax: p.x, az: p.z, agl0: p.y - d.sim.groundY, max: 0, last: 0, n: 0, wsum: 0, wmax: 0, aglMin: 1e9, aglMax: -1e9, stateBad: 0 }; };
      window.__qaAfterXrFrame = () => {
        const p = d.pos; if (!Number.isFinite(p.x + p.y + p.z)) { W.nan++; return; }
        const s = W.seg; if (!s) return;
        const r = Math.hypot(p.x - s.ax, p.z - s.az), agl = p.y - d.sim.groundY;
        s.n++; s.last = r; if (r > s.max) s.max = r; s.wsum += d.nat.wspd; if (d.nat.wspd > s.wmax) s.wmax = d.nat.wspd;
        if (agl < s.aglMin) s.aglMin = agl; if (agl > s.aglMax) s.aglMax = agl; if (d.sim.state !== 2) s.stateBad++;
      };
    });
    // 離陸 (B) → 飛行状態 → 手動 (A)。スティックは中立 = 位置安定でその場に留まる
    await pressBtn(page, 'right', 'b-button');
    const flying = await page.waitForFunction(() => window.__drone.sim.state === 2, null, { polling: 100, timeout: 120000 }).then(() => true, () => false);
    if (!flying) throw new Error('B で離陸して飛行状態 (ST_FLYING) にならない');
    if (await page.evaluate(() => window.__drone.sim.mode) !== 1) await pressBtn(page, 'right', 'a-button');
    const m = await page.evaluate(() => window.__drone.sim.mode);
    if (m !== 1) throw new Error(`A で手動にならない (mode=${m})`);
    await simWait(page, 2);
    // 低い所 (離陸高度 約 3 m) で 5 秒
    await page.evaluate(() => window.__qaNatSeg('low'));
    await simWait(page, 5);
    // 70 m まで上昇 (モード2: 左スティック上)
    await page.evaluate(() => window.__qaNatSeg('climb'));
    await stickXr(page, 'left', 0, -1);
    const t0 = await page.evaluate(() => window.__drone.sim.t);
    const reached = await page.waitForFunction((t) => { const d = window.__drone; return d.pos.y - d.sim.groundY >= 70 || d.sim.t > t + 45; }, t0, { polling: 50, timeout: 240000 }).then(() => page.evaluate(() => window.__drone.pos.y - window.__drone.sim.groundY >= 70), () => false);
    await stickXr(page, 'left', 0, 0);
    if (!reached) res.failures.push('左スティック上で 70 m まで上昇できない (sim 45 秒)');
    await simWait(page, 2.5);
    // 高い所 (約 70 m) で 6 秒
    await page.evaluate(() => window.__qaNatSeg('high'));
    await simWait(page, 6);
    const R = await page.evaluate(() => { window.__qaAfterXrFrame = null; const d = window.__drone; return { W: window.__qaNat, state: d.sim.state, mode: d.sim.mode, hold: d.nat.hold }; });
    const L = R.W.segs.low, C2 = R.W.segs.climb, H = R.W.segs.high, wm = (s) => (s && s.n ? s.wsum / s.n : 0);
    Object.assign(res.metrics, {
      lowAgl: round(L.agl0, 2), lowMaxM: round(L.max, 3), lowLastM: round(L.last, 3), lowWindMean: round(wm(L), 2), lowWindMax: round(L.wmax, 2),
      climbMaxM: round(C2.max, 3), highAgl: round(H.agl0, 2), highMaxM: round(H.max, 3), highLastM: round(H.last, 3), highWindMean: round(wm(H), 2), highWindMax: round(H.wmax, 2),
    });
    res.notes.push(`低 (地上高 ${L.agl0.toFixed(2)} m・5 秒): 水平のずれ 最大 ${L.max.toFixed(3)} m 最後 ${L.last.toFixed(3)} m / 風速 平均 ${wm(L).toFixed(2)} 最大 ${L.wmax.toFixed(2)} m/s (許容 ${LOW_MAX} m)`);
    res.notes.push(`上昇中 (3 → 70 m): 上昇開始点からの水平のずれ 最大 ${C2.max.toFixed(2)} m (判定なし)`);
    res.notes.push(`高 (地上高 ${H.agl0.toFixed(1)} m・6 秒): 水平のずれ 最大 ${H.max.toFixed(3)} m 最後 ${H.last.toFixed(3)} m / 風速 平均 ${wm(H).toFixed(2)} 最大 ${H.wmax.toFixed(2)} m/s (許容 ${HIGH_MAX} m)`);
    if (R.W.nan) res.failures.push(`位置が NaN になった (${R.W.nan} フレーム)`);
    if (L.stateBad || H.stateBad) res.failures.push(`ホバリング中に飛行状態でなくなった (低 ${L.stateBad} / 高 ${H.stateBad} フレーム)`);
    if (L.agl0 < 1.0 || L.agl0 > 8) res.failures.push(`低いホバリングの地上高が ${L.agl0.toFixed(2)} m (離陸高度 約 3 m のはず。離陸直後の自動飛行で上下した?)`);
    if (L.max > LOW_MAX) res.failures.push(`位置安定 ON・風 強・地上高 ${L.agl0.toFixed(1)} m の 5 秒で水平に ${L.max.toFixed(2)} m 流された (許容 ${LOW_MAX} m)`);
    if (H.n && H.max > HIGH_MAX) res.failures.push(`位置安定 ON・風 強・地上高 ${H.agl0.toFixed(0)} m の 6 秒で水平に ${H.max.toFixed(2)} m 流された (許容 ${HIGH_MAX} m)`);
    if (!(wm(L) > 1.0)) res.failures.push(`地上高 ${L.agl0.toFixed(1)} m の風速の平均が ${wm(L).toFixed(2)} m/s: 自然の風「強」(平均 4.0 m/s) が効いていない`);
    if (reached && !(wm(H) > 1.2 * wm(L))) res.failures.push(`70 m の風速 (平均 ${wm(H).toFixed(2)} m/s) が 3 m (${wm(L).toFixed(2)} m/s) の 1.2 倍以下: 高度による風の増し (60 m 以上で ×2) が効いていない`);
    if (R.mode !== 1 || !R.hold) res.failures.push(`ホバリングの後に手動・位置安定 ON でない (mode=${R.mode} hold=${R.hold})`);

    // (b) natCycleWind: 3 → 0 → 1 → 2 → 3
    const b = await page.evaluate(() => { const d = window.__drone, o = []; for (let i = 0; i < 4; i++) { d.natCycleWind(); o.push(d.ex.wind); } return { o, ls: localStorage.getItem('mrdrone.wind') }; });
    res.notes.push(`(b) natCycleWind ×4 (3 から): ${b.o.join(' → ')} / 保存 mrdrone.wind=${b.ls}`);
    if (JSON.stringify(b.o) !== JSON.stringify([0, 1, 2, 3])) res.failures.push(`(b) natCycleWind の順が違う: 3 から ${b.o.join(' → ')} (期待 0 → 1 → 2 → 3。3 の次は 0 に戻る)`);
    if (b.ls !== '3') res.failures.push(`(b) natCycleWind で選んだ風が保存されない (mrdrone.wind=${b.ls}, 期待 "3")`);
  });
}

// ---------------------------------------------------------------- replay — 試験場の再生: 組み立て・シーク・パネルのスティック表示 (モード1/2)
// rpStickXY / rpPanelDraw は __drone に公開されていないので、再生パネルのキャンバス (rp.pctx) に描かれた黄色の点 (今のスティックの位置) の位置で確かめる。
// ゲージ: 左 x=800〜896・右 x=910〜1006、y=146〜242 (幅 96)。中心 (848,194) / (958,194)、半径 r = 96/2 - 6 = 42。点の中心 = 中心 + (x·r, -y·r)
const RP_GZ = { r: 42, L: [848, 194], R: [958, 194] };
/** 記録の論理指令 [旋回 lx, 昇降 ly, 左右 rx, 前後 ry] → 期待する点の位置 (モード2: 左=(旋回,昇降) 右=(左右,前後) / モード1: 左=(旋回,前後) 右=(左右,昇降))。null = NaN → 0、範囲外は ±1 */
function rpStickExpect(v, mode) {
  const c = (x) => (x == null ? 0 : Math.max(-1, Math.min(1, x))), [lx, ly, rx, ry] = v.map(c);
  const o = [lx, mode === 1 ? ry : ly, rx, mode === 1 ? ly : ry];
  return { L: [RP_GZ.L[0] + o[0] * RP_GZ.r, RP_GZ.L[1] - o[1] * RP_GZ.r], R: [RP_GZ.R[0] + o[2] * RP_GZ.r, RP_GZ.R[1] - o[3] * RP_GZ.r] };
}
/** ページ内: パネルのキャンバスから黄色 (#ffee66) の点の重心をゲージごとに */
function rpGaugeDots() {
  const x = window.__drone.rp.pctx; if (!x) return null;
  const img = x.getImageData(0, 0, 1024, 360).data;
  const find = (x0, y0, x1, y1) => { let n = 0, sx = 0, sy = 0; for (let y = y0; y < y1; y++) for (let xx = x0; xx < x1; xx++) { const i = (y * 1024 + xx) * 4; if (img[i] > 200 && img[i + 1] > 200 && img[i + 2] < 160 && img[i + 3] > 128) { n++; sx += xx + 0.5; sy += y + 0.5; } } return n ? { n, x: sx / n, y: sy / n } : { n: 0 }; };
  let frame = 0; for (let y = 146; y < 242; y += 4) { const i = (y * 1024 + 801) * 4; if (img[i + 3] > 0) frame++; }
  return { L: find(792, 138, 904, 252), R: find(904, 138, 1016, 252), frame };
}
async function replay(ctx) {
  const res = newResult();
  return withPage(ctx, res, openApp, async ({ page }) => {
    const f = await v17Features(page);
    if (!f.gauge) { skipScenario(ctx, res, `再生パネルのスティック表示 (v1.7) が無い版 (${f.ver})`); return; }
    await startViaUi(page, 'exam');
    await waitReady(page, 2).catch((e) => { throw new Error(`試験場に入れない: ${firstLine(e)}`); });
    await waitFrames(page, 10);
    // 軌跡を作る: 1P のお手本を最後まで (手動の試行より確実で短い)。固定時計 50ms/フレームで速く進める
    await page.evaluate((n) => window.__drone.exSetItem(n), EX_P);
    await qaFixedClock(page, 50);
    const r = await exDemoRun(page);
    res.notes.push(`お手本 1P: res=${r.res} sim ${r.simDur.toFixed(1)}s 区間 ${r.w.steps.join('→')}`);
    if (!r.done) throw new Error(`再生する軌跡を作れない: お手本が終わらない (res=${r.res} state=${r.state})`);
    // 再生へ: お手本を止めて手動・着陸・停止 → rpStart(直近の試行 / 無ければ直前のお手本)
    const st = await page.evaluate(() => {
      const d = window.__drone; d.exDemoStop();
      const latest = d.rpPickLatest(), src = latest || d.rec.lastDemo;
      return { latest: !!latest, lastDemo: !!d.rec.lastDemo, n: src ? src.n : 0, can: d.rpCanEnter(), err0: d.rec.err, ok: src ? d.rpStart(src) : false };
    });
    res.notes.push(`再生の元: rpPickLatest()=${st.latest ? 'あり' : 'なし (お手本は記録ボードに残らない)'} → ${st.latest ? '直近の試行' : 'rec.lastDemo'} (標本 ${st.n}) / rpCanEnter=${st.can} rpStart=${st.ok}`);
    if (!st.ok) throw new Error(`rpStart が受け付けない (rpCanEnter=${st.can}, 標本 ${st.n})`);
    const on = await page.waitForFunction(() => window.__drone.rp.on && !window.__drone.rp.pending, null, { polling: 50, timeout: 30000 }).then(() => true, () => false);
    const b = await page.evaluate(() => { const rp = window.__drone.rp; return { on: rp.on, pending: rp.pending, err: rp.err, stages: rp.buildStages ? rp.buildStages.map((v) => +v.toFixed(1)) : null, buildMs: rp.buildMs, stageMax: rp.stageMax, dur: rp.dur, panel: !!rp.pctx }; });
    Object.assign(res.metrics, { rpBuildMs: round(b.buildMs, 1), rpStageMaxMs: round(b.stageMax, 1), rpStages: b.stages ? b.stages.length : null, rpDur: round(b.dur, 1) });
    res.notes.push(`組み立て: 段 ${b.stages ? b.stages.length : '?'} (各 ms: ${b.stages ? b.stages.join(',') : '-'}) 計 ${round(b.buildMs, 1)}ms / 長さ ${round(b.dur, 1)}s`);
    if (!on) throw new Error(`再生の組み立て (RP_STAGES) が 30 秒で終わらない (rp.on=${b.on} pending=${b.pending} err=${b.err})`);
    if (!(b.dur > 1)) res.failures.push(`再生の長さが ${b.dur}s (軌跡が短すぎる)`);
    // シーク・速さ・一時停止・事象への移動・お手本の幽霊 (どれも rpFrame の例外は rec.err に数えられるので、それも見る)
    const seq = [['rpSeek(0)', (d) => d.rpSeek(0)], ['rpSeek(長さ/2)', (d) => d.rpSeek(d.rp.dur / 2)], ['rpSpeed(+1)', (d) => d.rpSpeed(1)], ['rpToggle', (d) => d.rpToggle()], ['rpJump(+1)', (d) => d.rpJump(1)], ['rpJump(-1)', (d) => d.rpJump(-1)],
      ['rpToggleGhost', (d) => d.rpToggleGhost()], ['rpSeek(長さ)', (d) => d.rpSeek(d.rp.dur)], ['rpToggle (末尾から再生)', (d) => d.rpToggle()], ['rpSpeed(-2)', (d) => d.rpSpeed(-2)], ['rpSeek(-5)', (d) => d.rpSeek(-5)], ['rpToggleGhost', (d) => d.rpToggleGhost()]];
    const log = [];
    for (const [name, fn] of seq) {
      const v = await page.evaluate(`(() => { const d = window.__drone; (${fn.toString()})(d); return { t: d.rp.t, on: d.rp.on, playing: d.rp.playing, si: d.rp.si }; })()`);
      await waitFrames(page, 3);
      const after = await page.evaluate(() => ({ t: window.__drone.rp.t, on: window.__drone.rp.on, err: window.__drone.rec.err }));
      log.push(`${name}: t=${v.t.toFixed(2)}→${after.t.toFixed(2)}`);
      if (!after.on) { res.failures.push(`${name} の後に再生が終わってしまった (rp.on=false)`); break; }
      if (!Number.isFinite(after.t) || after.t < 0 || after.t > b.dur + 1e-6) res.failures.push(`${name} の後の rp.t=${after.t} が範囲 [0, ${b.dur}] の外`);
    }
    res.notes.push(`操作: ${log.join(' / ')}`);
    if (Math.abs(await page.evaluate(() => { const d = window.__drone; d.rpSeek(d.rp.dur * 0.3); return d.rp.t - d.rp.dur * 0.3; })) > 1e-6) res.failures.push('rpSeek(長さ×0.3) で rp.t がその時刻にならない');

    // パネルのスティック表示: 記録の指令 (S[8..11]) を全標本で書き換え、一時停止して描かせ、黄色の点の位置を期待値と比べる
    if (!b.panel) res.failures.push('再生パネルのキャンバス (rp.pctx) が無い');
    else {
      const TOL = 2.5;
      const cases = [[2, [0.5, 0.8, -0.3, -0.6], 'モード2'], [1, [0.5, 0.8, -0.3, -0.6], 'モード1'], [1, [null, 3, -5, null], 'モード1・NaN と範囲外'], [2, [null, 3, -5, null], 'モード2・NaN と範囲外']];
      for (const [mode, v, tag] of cases) {
        await page.evaluate(([mo, vals]) => {
          const d = window.__drone, D = d.rp.data, ST = d.C.REC_STRIDE;
          const el = document.getElementById('stickmode'); if (el.value !== String(mo)) { el.value = String(mo); el.dispatchEvent(new Event('change')); }
          for (let i = 0; i < D.n; i++) for (let c = 0; c < 4; c++) D.d[i * ST + 8 + c] = vals[c] == null ? NaN : vals[c];
          if (d.rp.playing) d.rpToggle();
          d.rpSeek(d.rp.dur / 2);   // rp.nowF = -1 → 次のフレームでパネルを描き直す
        }, [mode, v]);
        await waitFrames(page, 4);
        const g = await page.evaluate(rpGaugeDots);
        const e = rpStickExpect(v, mode);
        const fmtP = (p) => (p.n ? `(${p.x.toFixed(1)},${p.y.toFixed(1)}) ${p.n}px` : '点なし');
        res.notes.push(`スティック ${tag} 指令 [旋回,昇降,左右,前後]=${JSON.stringify(v)}: 左 ${fmtP(g.L)} 期待 (${e.L.map((x) => x.toFixed(1)).join(',')}) / 右 ${fmtP(g.R)} 期待 (${e.R.map((x) => x.toFixed(1)).join(',')})`);
        for (const [side, p, q] of [['左', g.L, e.L], ['右', g.R, e.R]]) {
          if (p.n < 40) res.failures.push(`再生パネル (${tag}): ${side}スティックのゲージに今の位置の点 (黄) が見つからない (${p.n}px)`);
          else if (Math.hypot(p.x - q[0], p.y - q[1]) > TOL) res.failures.push(`再生パネル (${tag}): ${side}スティックの点が (${p.x.toFixed(1)},${p.y.toFixed(1)}) / 期待 (${q[0].toFixed(1)},${q[1].toFixed(1)}) (指令 ${JSON.stringify(v)} → rpStickXY の割り当てが違う)`);
        }
        if (!g.frame) res.failures.push(`再生パネル (${tag}): 左ゲージの枠が描かれていない`);
      }
      await page.evaluate(() => { const el = document.getElementById('stickmode'); el.value = '2'; el.dispatchEvent(new Event('change')); });
    }
    const e1 = await page.evaluate(() => ({ err: window.__drone.rec.err, last: window.__drone.rec.errLast }));
    if (e1.err > st.err0) res.failures.push(`再生中に例外 (rec.err +${e1.err - st.err0}): ${e1.last}`);
    // 終了: 物が場面から外れる
    const x = await page.evaluate(() => { const d = window.__drone; d.rpExit(); return { on: d.rp.on, root: !!d.scene.getObjectByName('rpRoot'), panel: !!d.camera.getObjectByName('rpPanel') || !!d.scene.getObjectByName('rpPanel'), exits: d.rp.exits }; });
    await waitFrames(page, 3);
    res.notes.push(`rpExit: rp.on=${x.on} rpRoot=${x.root} rpPanel=${x.panel} exits=${x.exits}`);
    if (x.on) res.failures.push('rpExit の後も rp.on=true');
    if (x.root || x.panel) res.failures.push(`rpExit の後も再生の物が残っている (rpRoot=${x.root} rpPanel=${x.panel})`);
  });
}

// ---------------------------------------------------------------- gamepad — PC (XR 非提示) のゲームパッド: 偽の navigator.getGamepads で操作
/** XR を「非対応」に見せて開始画面を PCプレビューの経路にする + 偽のゲームパッド (標準配置 1 台と、無視されるべき 'xr-standard' 1 台)。
 *  iwer の注入 (xr-inject) との init script の順序は不定なので、xr-inject が window.__xrdev を入れた時点 (installRuntime の後) に isSessionSupported を差し替える。 */
function installDesktopPads() {
  const noXr = () => { const xs = navigator.xr; if (!xs) return; try { Object.defineProperty(xs, 'isSessionSupported', { configurable: true, writable: true, value: () => Promise.resolve(false) }); window.__qaNoXr = true; } catch (e) { window.__qaNoXrErr = String(e); } };
  if (window.__xrdev) noXr();
  else { let dev; Object.defineProperty(window, '__xrdev', { configurable: true, enumerable: true, get() { return dev; }, set(v) { dev = v; noXr(); } }); }
  const mk = (index, mapping, id) => ({ id, index, mapping, connected: true, timestamp: 0, axes: [0, 0, 0, 0], buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })), vibrationActuator: null });
  const P = window.__qaPads = { calls: 0 };
  P.xr = mk(0, 'xr-standard', 'QA XR controller (xr-standard)'); P.std = mk(1, 'standard', 'QA Fake Pad (STANDARD GAMEPAD)');
  P.list = [P.xr, P.std];
  const set = (g, i, v) => { const b = g.buttons[i]; b.pressed = !!v; b.touched = !!v; b.value = v ? 1 : 0; g.timestamp++; };
  P.btn = (i, v) => set(P.std, i, v); P.xrBtn = (i, v) => set(P.xr, i, v);
  P.axis = (i, v) => { P.std.axes[i] = v; P.std.timestamp++; }; P.xrAxis = (i, v) => { P.xr.axes[i] = v; };
  P.event = (type, g) => { const e = new Event(type); Object.defineProperty(e, 'gamepad', { value: g }); window.dispatchEvent(e); };
  P.unplug = () => { P.std.connected = false; P.list = []; P.event('gamepaddisconnected', P.std); };
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, writable: true, value: () => { P.calls++; return P.list.slice(); } });
}
async function openDesktop(ctx, query) {
  const q = await newQaPage(ctx.browser, ctx.injectPath, ctx.track);
  await q.page.addInitScript(installDesktopPads);
  await q.page.goto(`${ctx.baseUrl}/index.html?${query}`, { waitUntil: 'load' });
  await q.page.waitForFunction(() => !!document.querySelector('#modeGrid .mode') && !!window.__drone, null, { timeout: 30000 });
  return q;
}
/** デスクトップの描画ループ (window の rAF) を n 回待つ */
const rafFrames = (page, n) => page.evaluate((k) => new Promise((r) => { let i = 0; const f = () => (++i >= k ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); }), n);
async function gamepad(ctx) {
  const res = newResult();
  // 1) ?padaxes=3,-2,0,-1 の解析と padAxes / padParseAxes (純粋関数)
  await withPage(ctx, res, (c) => openWith(c, 'debug&padaxes=3,-2,0,-1'), async ({ page }) => {
    const f = await v17Features(page);
    if (!f.pad) { skipScenario(ctx, res, `ゲームパッド (padAxes / readGamepad) が無い版 (${f.ver})`); return; }
    const p = await page.evaluate(() => {
      const d = window.__drone, P = d.padParseAxes;
      return {
        map: d.pad.map, on: d.pad.on,
        cases: { '0,1,2': P('0,1,2'), 'a,b,c,d': P('a,b,c,d'), '100,0,0,0': P('100,0,0,0'), '': P(''), ' 1 , -0 ,2,3': P(' 1 , -0 ,2,3'), null: P(null) },
        ax1: d.padAxes({ axes: [0.1, 0.2, 0.3, 0.4] }, d.pad.map),
        ax2: d.padAxes({ axes: [NaN, 5, -5] }, d.PAD_AXES_DEF),
        ax3: d.padAxes({ axes: [0.5, -0.5, 0.25, 1] }),
        ax4: d.padAxes(null),
      };
    });
    res.notes.push(`?padaxes=3,-2,0,-1 → pad.map=${JSON.stringify(p.map)} / padParseAxes: ${Object.entries(p.cases).map(([k, v]) => `"${k}"=${JSON.stringify(v)}`).join(' ')} / padAxes: [0.1,0.2,0.3,0.4]→${JSON.stringify(p.ax1)} [NaN,5,-5]→${JSON.stringify(p.ax2)}`);
    const want = [{ i: 3, s: 1 }, { i: 2, s: -1 }, { i: 0, s: 1 }, { i: 1, s: -1 }];
    if (JSON.stringify(p.map) !== JSON.stringify(want)) res.failures.push(`?padaxes=3,-2,0,-1 の解析が違う: pad.map=${JSON.stringify(p.map)} (期待 ${JSON.stringify(want)})`);
    for (const k of ['0,1,2', 'a,b,c,d', '100,0,0,0', '', 'null']) if (p.cases[k] !== null) res.failures.push(`padParseAxes("${k}") が null でない: ${JSON.stringify(p.cases[k])} (4つの 0〜99 でなければ null = 既定の並び)`);
    if (JSON.stringify(p.cases[' 1 , -0 ,2,3']) !== JSON.stringify([{ i: 1, s: 1 }, { i: 0, s: -1 }, { i: 2, s: 1 }, { i: 3, s: 1 }])) res.failures.push(`padParseAxes(" 1 , -0 ,2,3") が違う: ${JSON.stringify(p.cases[' 1 , -0 ,2,3'])}`);
    const near = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
    // map 3,-2,0,-1: 左X=軸3 / 左Y=-軸2 (Y は上が + なので符号をもう一度反転 → +軸2) / 右X=軸0 / 右Y=-軸1 (→ +軸1)
    if (!near(p.ax1, [0.4, 0.3, 0.1, 0.2])) res.failures.push(`padAxes(軸 [0.1,0.2,0.3,0.4], 3,-2,0,-1) = ${JSON.stringify(p.ax1)} (期待 [0.4,0.3,0.1,0.2])`);
    if (!near(p.ax2, [0, -1, -1, 0])) res.failures.push(`padAxes(軸 [NaN,5,-5], 既定) = ${JSON.stringify(p.ax2)} (期待 [0,-1,-1,0]: NaN・無い軸は 0、範囲外は ±1、Y は上が +)`);
    if (!near(p.ax3, [0.5, 0.5, 0.25, -1])) res.failures.push(`padAxes(軸 [0.5,-0.5,0.25,1], 既定) = ${JSON.stringify(p.ax3)} (期待 [0.5,0.5,0.25,-1])`);
    if (!near(p.ax4, [0, 0, 0, 0])) res.failures.push(`padAxes(null) = ${JSON.stringify(p.ax4)} (期待 [0,0,0,0])`);
  });
  if (res.missing) return finish(res);
  // 2) PCプレビュー (MR) を偽のゲームパッドで操作
  await withPage(ctx, res, (c) => openDesktop(c, 'debug'), async ({ page }) => {
    const pc = await page.evaluate(() => ({ noXr: !!window.__qaNoXr, err: window.__qaNoXrErr || '', watch: !document.querySelector('#modeGrid .mode[data-mode="watch"]').hidden }));
    if (!pc.noXr || !pc.watch) throw new Error(`PCプレビューの経路に入れない (isSessionSupported の差し替え=${pc.noXr} ${pc.err} / 観戦カードの表示=${pc.watch})`);
    await page.click('#modeGrid .mode[data-mode="mr"]');
    await page.waitForSelector('#btn:not([disabled])', { timeout: 10000 });
    const label = (await page.textContent('#btn')) || '';
    await page.click('#btn');
    const started = await page.waitForFunction(() => document.getElementById('start').classList.contains('hidden') && window.__drone.placed, null, { polling: 100, timeout: 20000 }).then(() => true, () => false);
    if (!started) throw new Error(`PCプレビューを開始できない (ボタン "${label}")`);
    res.notes.push(`PCプレビュー開始 (ボタン "${label}")`);
    await rafFrames(page, 10);
    const st = () => page.evaluate(() => { const d = window.__drone; return { y: d.pos.y, yaw: d.sim.yaw, state: d.sim.state, mode: d.sim.mode, xit: d.xit.open, idx: d.pad.idx, std: d.pad.std, id: d.pad.id, held: d.pad.held.slice(), keys: Array.from(d.keys), lx: d.input.lx, ly: d.input.ly, xr: d.renderer.xr.isPresenting, calls: window.__qaPads.calls }; });
    const padPress = async (i) => { await page.evaluate((b) => window.__qaPads.btn(b, 1), i); await rafFrames(page, 4); await page.evaluate((b) => window.__qaPads.btn(b, 0), i); await rafFrames(page, 4); };
    // 接続: 'xr-standard' は無視、標準配置のパッドを使う
    await page.evaluate(() => { const P = window.__qaPads; P.event('gamepadconnected', P.xr); P.event('gamepadconnected', P.std); });
    await rafFrames(page, 6);
    const s0 = await st();
    res.notes.push(`接続: pad.idx=${s0.idx} std=${s0.std} id="${s0.id}" getGamepads 呼び出し ${s0.calls}回 / state=${s0.state} mode=${s0.mode} XR提示=${s0.xr}`);
    if (!s0.calls) res.failures.push('readGamepad が navigator.getGamepads を呼ばない (PCプレビュー中にゲームパッドを読んでいない)');
    if (s0.idx !== 1 || !s0.std) res.failures.push(`標準配置のパッド (index 1) が選ばれない: pad.idx=${s0.idx} std=${s0.std} id="${s0.id}"`);
    // 'xr-standard' のパッドの B (新しい押下) とスティックは効かない
    await page.evaluate(() => { const P = window.__qaPads; P.xrBtn(1, 1); P.xrAxis(1, -1); });
    await rafFrames(page, 8);
    const s1 = await st();
    await page.evaluate(() => { const P = window.__qaPads; P.xrBtn(1, 0); P.xrAxis(1, 0); });
    if (s1.state !== 0 || Math.abs(s1.y - s0.y) > 0.01) res.failures.push(`'xr-standard' のパッドの B / スティックで機体が動いた (state ${s0.state}→${s1.state}, y ${s0.y.toFixed(3)}→${s1.y.toFixed(3)}): XRコントローラーを二重に読んでいる`);
    // B (button 1) = T: 離陸
    await padPress(1);
    const took = await page.waitForFunction(() => window.__drone.sim.state !== 0, null, { polling: 50, timeout: 5000 }).then(() => true, () => false);
    const s2 = await st();
    res.notes.push(`B: state ${s1.state} → ${s2.state}`);
    if (!took) { res.failures.push(`パッドの B (button 1) で離陸しない (state=${s2.state}, keys=${s2.keys.join(',')})`); return; }
    const fl = await page.waitForFunction(() => window.__drone.sim.state === 2, null, { polling: 100, timeout: 30000 }).then(() => true, () => false);
    if (!fl) throw new Error('離陸後に飛行状態 (ST_FLYING) にならない');
    // A (button 0) = M: 自動 → 手動
    const m0 = (await st()).mode;
    await padPress(0);
    const s3 = await st();
    res.notes.push(`A: mode ${m0} → ${s3.mode}`);
    if (s3.mode === m0) res.failures.push(`パッドの A (button 0) で自動/手動が切り替わらない (mode=${s3.mode})`);
    if (s3.mode !== 1) await padPress(0);
    // モード2: 左スティック下 (軸1 = +1) で下降 → 左スティック上 (軸1 = -1) で上昇 (自動飛行で部屋の天井近くにいても上昇を測れるように、先に下げる)
    await simWait(page, 0.8);
    const yd = (await st()).y;
    await page.evaluate(() => window.__qaPads.axis(1, 1));
    await page.waitForFunction((y) => window.__drone.pos.y < Math.min(y - 0.2, 1.2), yd, { polling: 50, timeout: 8000 }).catch(() => {});
    await page.evaluate(() => window.__qaPads.axis(1, 0));
    const ydn = (await st()).y;
    res.notes.push(`左スティック下 (モード2): y ${yd.toFixed(3)} → ${ydn.toFixed(3)}`);
    if (!(ydn < yd - 0.1)) res.failures.push(`モード2で左スティック下 (軸1=+1) を倒しても下降しない (y ${yd.toFixed(3)} → ${ydn.toFixed(3)})`);
    await simWait(page, 0.6, 30000);
    const y0 = (await st()).y;
    await page.evaluate(() => window.__qaPads.axis(1, -1));
    await simWait(page, 1.0, 30000);
    const s4 = await st();
    await page.evaluate(() => window.__qaPads.axis(1, 0));
    res.notes.push(`左スティック上 1 秒 (モード2): y ${y0.toFixed(3)} → ${s4.y.toFixed(3)} (+${(s4.y - y0).toFixed(3)} m) input.ly=${s4.ly.toFixed(2)}`);
    if (!(s4.y - y0 >= 0.2)) res.failures.push(`モード2で左スティック上 (軸1=-1) を 1 秒倒しても上昇しない (+${(s4.y - y0).toFixed(3)} m, input.ly=${s4.ly.toFixed(2)})`);
    // Back (button 8) = 終了メニュー / B で閉じる (離着陸はしない)
    await simWait(page, 0.5, 30000);
    await padPress(8);
    const s5 = await st();
    if (!s5.xit) res.failures.push('パッドの Back (button 8) で終了メニュー (xit.open) が開かない');
    await padPress(1);
    await rafFrames(page, 8);
    const s6 = await st();
    res.notes.push(`Back: xit.open=${s5.xit} → B: xit.open=${s6.xit} state=${s6.state}`);
    if (s5.xit && s6.xit) res.failures.push('終了メニュー中にパッドの B (button 1) で閉じない');
    if (s6.state !== 2) res.failures.push(`終了メニューを B で閉じたら離着陸も動いた (state=${s6.state}, 期待 2 = 飛行のまま)`);
    // 外す: 十字キー左 (button 14 = ArrowLeft) と左スティック右を押したまま外しても、入力が残らない
    await page.evaluate(() => { const P = window.__qaPads; P.btn(14, 1); P.axis(0, 1); });
    await rafFrames(page, 3);
    const yawA = (await st()).yaw;
    await simWait(page, 0.6, 30000);
    const s7 = await st();
    const dYawHold = Math.abs(Math.atan2(Math.sin(s7.yaw - yawA), Math.cos(s7.yaw - yawA)));
    res.notes.push(`十字キー左 + 左スティック右を押したまま: Δyaw ${dYawHold.toFixed(3)} rad / keys=${s7.keys.join(',')} held=${s7.held.join(',')}`);
    if (dYawHold < 0.1) res.failures.push(`十字キー左 / 左スティックで旋回しない (Δyaw ${dYawHold.toFixed(3)} rad)`);
    if (!s7.keys.includes('ArrowLeft')) res.failures.push(`十字キー左 (button 14) で ArrowLeft が押下中にならない (keys=${s7.keys.join(',')})`);
    await page.evaluate(() => window.__qaPads.unplug());
    await rafFrames(page, 4);
    await simWait(page, 0.4, 30000);
    const s8 = await st();
    await simWait(page, 0.8, 30000);
    const s9 = await st();
    const dYawAfter = Math.abs(Math.atan2(Math.sin(s9.yaw - s8.yaw), Math.cos(s9.yaw - s8.yaw)));
    res.metrics.yawAfterUnplug = round(dYawAfter, 4);
    res.notes.push(`外した後: pad.idx=${s9.idx} held=[${s9.held.join(',')}] keys=[${s9.keys.join(',')}] input.lx=${s9.lx} / 0.8 秒の Δyaw ${dYawAfter.toFixed(4)} rad / state=${s9.state}`);
    if (s9.idx !== -1) res.failures.push(`gamepaddisconnected の後も pad.idx=${s9.idx} (期待 -1)`);
    if (s9.held.length || s9.keys.includes('ArrowLeft')) res.failures.push(`外した後も押下中のキーが残る (held=[${s9.held.join(',')}] keys=[${s9.keys.join(',')}]): 十字キーが押しっぱなしになる`);
    if (s9.lx !== 0) res.failures.push(`外した後も input.lx=${s9.lx} (スティックの値が残る)`);
    if (dYawAfter > 0.02) res.failures.push(`外した後も旋回し続ける (0.8 秒で ${dYawAfter.toFixed(3)} rad)`);
  });
  return finish(res);
}

// ---------------------------------------------------------------- recio — 記録の書き出し・読み込み (JSON) と 試験員の指示をもう一度 (exRepeat)
/** ページの中で: 小さな正しい記録のファイル (受験者 QA_RECIO_NAME の要約 2 件 + 軌跡 1 件 + ベスト得点) を recExportObj で作る (q は recPack の Int16 → base64) */
const QA_RECIO_NAME = 'QA記録';
function recioMakeFile(name) {
  const d = window.__drone, I0 = d.EX_ITEMS[0], I4 = d.EX_ITEMS[4], ts0 = Date.now() - 3600 * 1000, ST = d.C.REC_STRIDE, n = 200;
  const faults = [{ n: 'QAの減点', w: '', p: 1, t: 5, l: 'ピルエット', f: false }];
  const mk = (it, item, ts, sfx, extra) => Object.assign({ id: ts.toString(36) + '-' + sfx, ts, profile: name, subj: it.id, item, grade: it.grade, world: 'vr', scale: 1, wind: 0, atti: false, date: new Date(ts).toISOString(), dur: 10, limit: it.limit,
    score: 95, result: 'pass', why: '', name: it.name, faults: [], metrics: null, advice: [], suggest: '', hasTrack: false, fit: false, v: 'qa', sv: 1 }, extra);
  const a0 = mk(I0, 0, ts0, 'qa01', { score: 85, dur: 100, metrics: { T: { total: 100 }, alt: { meanAbs: 0.1 }, stops: [{ over: 0.2 }, { over: null }] } });
  const a4 = mk(I4, 4, ts0 + 60000, 'qa02', { faults, metrics: { T: { total: 10 }, alt: { meanAbs: 0.1 }, pir: { T: 20 } }, advice: [{ id: 'qa', kind: 'fix', title: 'QAの助言', obs: 'QAの観察', tip: 'QAのこつ', pts: 1, sev: 0.1, fi: [0] }] });
  const buf = new Float32Array(n * ST);
  for (let i = 0; i < n; i++) { const o = i * ST; buf[o] = i / 20; buf[o + 1] = 0.5 * Math.sin(i / 30); buf[o + 2] = i < 10 || i > n - 10 ? 0 : 3.5; buf[o + 3] = 0.5 * Math.cos(i / 30); buf[o + 4] = i * 0.01; buf[o + 7] = 0.3; buf[o + 8] = 0.1; buf[o + 12] = i < 20 ? 0 : i < 40 ? 1 : 2; }
  const pk = d.recPack(buf, n);
  const st = (k, leg, txt, a1) => ({ k, leg, txt, ph: 0, nose: 0, a0: a1, a1, tx: 0, tz: 0, fx: null, fz: 0, cx: 0, cz: 0, dir: 1, toH: false, settle: false, dur: 0 });
  const tr = { id: a4.id, sv: 1, n, q: pk.q, sc: pk.sc, ev: { n: 4, t: [0, 1, 2, 5], k: [1, 1, 1, 2], a: [-1, 2, -1, 0], b: [0, 1, 2, 1] }, plan: [st('idle', '待機', -1, null), st('takeoff', '離陸', 2, 3.5), st('pir', 'ピルエット', -1, 3.5)],
    info: { item: 4, scale: 1, world: 'vr', wind: 0, atti: false, dur: 10, score: 95, res: 1 }, faults };
  const file = JSON.parse(JSON.stringify(d.recExportObj([a0, a4], [tr], { [name]: { [I4.id]: 95 } })));
  return { json: JSON.stringify(file), ids: [a0.id, a4.id], trackId: a4.id, n, best: I4.id };
}
async function recio(ctx) {
  const res = newResult();
  return withPage(ctx, res, openApp, async ({ page }) => {
    const has = await page.evaluate(() => { const d = window.__drone; return { io: !!(d && typeof d.recImportObj === 'function'), rep: !!(d && typeof d.exRepeat === 'function'), ver: (document.getElementById('ver') || {}).textContent || '' }; });
    if (!has.io) { skipScenario(ctx, res, `記録の書き出し・読み込み (__drone.recImportObj) が無い版 (${has.ver})`); return; }
    const F = await page.evaluate(recioMakeFile, QA_RECIO_NAME);
    const dbRows = () => page.evaluate(async (nm) => {   // 本物の IndexedDB の中身 (その受験者の要約・軌跡)
      const d = window.__drone; await d.storeOpen(); await d.store.chain; if (d.store.mode !== 'idb') return { mode: d.store.mode, rows: [], tracks: [], all: -1 };
      const p = (r) => new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
      const tx = d.store.db.transaction(['attempts', 'tracks'], 'readonly');
      const rows = await p(tx.objectStore('attempts').index('profile').getAll(nm)), tracks = await p(tx.objectStore('tracks').getAllKeys()), all = await p(tx.objectStore('attempts').count());
      return { mode: d.store.mode, rows: rows.map((r) => ({ id: r.id, hasTrack: r.hasTrack, item: r.item })), tracks, all };
    }, QA_RECIO_NAME);
    const msg = () => page.evaluate(() => document.getElementById('msg').textContent);

    // (1) 開始画面の「記録を読み込む」(ファイル入力) で読み込む → 本物の IndexedDB に 2 件 + 軌跡 1 件
    await page.setInputFiles('#recFile', { name: 'qa-records.json', mimeType: 'application/json', buffer: Buffer.from(F.json) });
    await page.waitForFunction(() => /記録を .*件読み込みました|新しい記録はありませんでした|読み込めませんでした/.test(document.getElementById('msg').textContent), null, { polling: 50, timeout: 20000 });
    const m1 = await msg(), db1 = await dbRows();
    const ui1 = await page.evaluate(() => ({ file: document.getElementById('recFile').value, exp: document.getElementById('recExp').disabled, imp: document.getElementById('recImp').disabled }));
    res.notes.push(`読み込み (ファイル入力): 「${m1}」 / IndexedDB: mode=${db1.mode} 要約 ${db1.rows.length} 件 軌跡 ${db1.tracks.length} 件`);
    if (db1.mode !== 'idb') res.failures.push(`保存が IndexedDB でない (store.mode=${db1.mode}): 本物の IndexedDB で確かめられない`);
    if (!/記録を 2 件読み込みました/.test(m1)) res.failures.push(`読み込みの知らせが違う: 「${m1}」 (期待「記録を 2 件読み込みました」)`);
    if (db1.rows.length !== 2 || !F.ids.every((id) => db1.rows.some((r) => r.id === id))) res.failures.push(`IndexedDB の要約が ${db1.rows.length} 件 (期待 2 件: ${F.ids.join(',')})`);
    if (!db1.tracks.includes(F.trackId) || !db1.rows.some((r) => r.id === F.trackId && r.hasTrack)) res.failures.push(`IndexedDB に軌跡 ${F.trackId} が無い、または要約の hasTrack が false`);
    if (ui1.file !== '' || ui1.exp || ui1.imp) res.failures.push(`読み込みの後: ファイル入力が空に戻らない、またはボタンが無効のまま (value="${ui1.file}" 書き出し disabled=${ui1.exp} 読み込み disabled=${ui1.imp})`);
    const best = await page.evaluate((k) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (e) { return null; } }, 'mrdrone.exbest:' + QA_RECIO_NAME);
    if (!best || best[F.best] !== 95) res.failures.push(`ベスト得点が統合されない (mrdrone.exbest:${QA_RECIO_NAME}=${JSON.stringify(best)})`);

    // (2) 同じファイルをもう一度 (ファイル入力は毎回空に戻るので、同じファイルでも change が起きる) → 全部重複・増えない
    await page.evaluate(() => { document.getElementById('msg').textContent = ''; });
    await page.setInputFiles('#recFile', { name: 'qa-records.json', mimeType: 'application/json', buffer: Buffer.from(F.json) });
    await page.waitForFunction(() => document.getElementById('msg').textContent.length > 0 && !/読み込んでいます/.test(document.getElementById('msg').textContent), null, { polling: 50, timeout: 20000 });
    const m2 = await msg(), db2 = await dbRows();
    const r2 = await page.evaluate((j) => window.__drone.recImportObj(JSON.parse(j)), F.json);
    res.notes.push(`もう一度 (ファイル入力): 「${m2}」 / recImportObj: added=${r2.added} dup=${r2.dup} bad=${r2.bad}`);
    if (!/新しい記録はありませんでした/.test(m2) || !/重複 2 件/.test(m2)) res.failures.push(`同じファイルの再読み込みの知らせが違う: 「${m2}」 (期待「新しい記録はありませんでした（重複 2 件…」)`);
    if (!r2.ok || r2.added !== 0 || r2.dup !== 2) res.failures.push(`再読み込み (recImportObj) が全部重複にならない: ${JSON.stringify(r2)}`);
    if (db2.rows.length !== 2 || db2.all !== db1.all) res.failures.push(`再読み込みで IndexedDB の行が変わった (要約 ${db1.rows.length}→${db2.rows.length}, 全体 ${db1.all}→${db2.all})`);

    // (3) 不正なファイル → 断る・何も書かない (全体の形の違い / 行がすべて不正 / プロトタイプ汚染の試み)
    const bad = await page.evaluate(async (j) => {
      const d = window.__drone, f = JSON.parse(j), out = [];
      const a = JSON.parse(JSON.stringify(f)); a.extra = 1; out.push(['未知のキー', await d.recImportObj(a)]);
      const b = JSON.parse(JSON.stringify(f)); b.schema = 2; out.push(['schema 2', await d.recImportObj(b)]);
      const c = JSON.parse(JSON.stringify(f)); c.attempts.forEach((r) => { r.id = 'q' + r.id.slice(1, -4) + 'zzzz'; r.score = 1e9; }); c.tracks = []; out.push(['点が範囲外の行だけ', await d.recImportObj(c)]);
      const e = JSON.parse(j.replace('"metrics":{', '"metrics":{"__proto__":{"polluted":1},')); e.attempts.forEach((r) => { r.id = 'p' + r.id.slice(1); }); e.tracks = []; out.push(['指標に __proto__', await d.recImportObj(e)]);
      return { out: out.map(([k, r]) => [k, r.ok, r.added, r.bad, r.err]), polluted: ({}).polluted !== undefined || Object.prototype.polluted !== undefined };
    }, F.json);
    const db3 = await dbRows();
    res.notes.push(`不正なファイル: ${bad.out.map(([k, ok, add, b, err]) => `${k}: ok=${ok} added=${add} bad=${b}${err ? ' 「' + err + '」' : ''}`).join(' / ')}`);
    for (const [k, ok, add, b] of bad.out) { if (add !== 0) res.failures.push(`不正なファイル (${k}) で ${add} 件読み込んだ`); if (ok && !(b > 0)) res.failures.push(`不正なファイル (${k}) が bad に数えられない`); }
    if (bad.out[0][1] || bad.out[1][1]) res.failures.push('全体の形が違うファイル (未知のキー / schema 2) を ok=true で受け付けた');
    if (bad.polluted) res.failures.push('Object.prototype が汚染された (__proto__ のキーを写した)');
    if (db3.all !== db1.all) res.failures.push(`不正なファイルの後に IndexedDB の行数が変わった (${db1.all}→${db3.all})`);

    // (4) 書き出し: recExportAll に読み込んだ行・軌跡が入り、その出力は recImportCheck を通る。開始画面の「記録を書き出す」でファイル名がこの端末の日付
    const ex = await page.evaluate(async (ids) => {
      const d = window.__drone, o = await d.recExportAll(), P = d.recImportCheck(JSON.parse(JSON.stringify(o)));
      return { n: o.attempts.length, has: ids.map((id) => o.attempts.some((a) => a.id === id)), tr: o.tracks.map((t) => t.id), hasTrack: o.attempts.filter((a) => a.hasTrack).map((a) => a.id), ok: P.ok, bad: P.bad, nP: P.attempts.length };
    }, F.ids);
    res.notes.push(`recExportAll: 要約 ${ex.n} 件 軌跡 ${ex.tr.length} 件 / recImportCheck ok=${ex.ok} bad=${ex.bad}`);
    if (!ex.has.every(Boolean)) res.failures.push(`書き出しに読み込んだ行が無い (${F.ids.filter((_, i) => !ex.has[i]).join(',')})`);
    if (!ex.tr.includes(F.trackId) || !ex.hasTrack.includes(F.trackId)) res.failures.push(`書き出しに軌跡 ${F.trackId} が無い、または hasTrack が false`);
    if (!ex.ok || ex.bad !== 0 || ex.nP !== ex.n) res.failures.push(`書き出したファイルが recImportCheck を通らない (ok=${ex.ok} bad=${ex.bad} ${ex.nP}/${ex.n})`);
    const dl = page.waitForEvent('download', { timeout: 15000 }).catch(() => null);
    await page.evaluate(() => document.getElementById('recExp').click());
    const dlv = await dl;
    await page.waitForFunction(() => /書き出しました|書き出せませんでした|書き出す記録がありません/.test(document.getElementById('msg').textContent), null, { polling: 50, timeout: 15000 }).catch(() => {});
    const m4 = await msg(), want = await page.evaluate(() => { const t = new Date(), p = (v) => String(v).padStart(2, '0'); return 'mrdrone-records-' + t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + '.json'; });
    res.notes.push(`「記録を書き出す」: 「${m4}」 / ダウンロード ${dlv ? dlv.suggestedFilename() : 'なし'}`);
    if (!m4.includes(want)) res.failures.push(`書き出しの知らせ「${m4}」にこの端末の日付のファイル名 ${want} が無い`);
    if (dlv) {
      if (dlv.suggestedFilename() !== want) res.failures.push(`ダウンロードのファイル名 ${dlv.suggestedFilename()} (期待 ${want})`);
      const p = await dlv.path().catch(() => null);
      if (p) { let j = null; try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { res.failures.push(`ダウンロードした JSON が読めない: ${firstLine(e)}`); } if (j && !(j.app === 'mr-drone' && F.ids.every((id) => j.attempts.some((a) => a.id === id)))) res.failures.push('ダウンロードした JSON に読み込んだ行が無い'); }
    } else res.notes.push('⚠ ダウンロードのイベントが来ない (ヘッドレスの環境による可能性。知らせの文で判定)');

    // (5) 試験場へ: 記録ボードがその受験者の行を見る、読み込んだ軌跡から再生できる
    await startViaUi(page, 'exam');
    await waitReady(page, 2).catch((e) => { throw new Error(`試験場に入れない: ${firstLine(e)}`); });
    await waitFrames(page, 10);
    const bd = await page.evaluate(async (nm) => {
      const d = window.__drone; d.recSetProfile(nm, false); await d.storeLoad(nm); d.exSetItem(4); if (d.sim.mode !== 1) d.exDemoStop();
      return { rows: d.storeRows(nm).length, hist: d.rbHist().length, nAll: d.rbStat().nAll, prof: d.prof.name };
    }, QA_RECIO_NAME);
    res.notes.push(`記録ボードのデータ (${bd.prof}): storeRows ${bd.rows} / rbHist ${bd.hist} / rbStat.nAll ${bd.nAll}`);
    if (bd.rows !== 2 || bd.hist !== 2 || bd.nAll !== 2) res.failures.push(`記録ボードが読み込んだ行を見ない (storeRows ${bd.rows} rbHist ${bd.hist} rbStat.nAll ${bd.nAll}, 期待 2)`);
    await page.waitForFunction(() => window.__drone.fade.phase === 0 && window.__drone.rpCanEnter(), null, { polling: 100, timeout: 20000 }).catch(() => {});
    const err0 = await page.evaluate(() => window.__drone.rec.err);
    // 記録ボードの 3 ページを描く (概要・科目 (止まる地点の行き過ぎ = stops を読む 2S)・履歴)
    const rbr = await page.evaluate(() => {
      const d = window.__drone, o = { open: d.rbOpen(), pages: [] };
      if (o.open) { for (const p of [0, 1, 2]) { try { d.rb.subj = 0; d.rbSetPage(p); d.rbDraw(); o.pages.push(p + ':ok'); } catch (e) { o.pages.push(p + ':' + String(e && e.message || e)); } } d.rbClose(true); }
      return o;
    });
    await waitFrames(page, 3);
    res.notes.push(`記録ボード: rbOpen=${rbr.open} ${rbr.pages.join(' ')}`);
    if (!rbr.open) res.failures.push('記録ボードが開かない (rbOpen=false)');
    for (const s of rbr.pages) if (!s.endsWith(':ok')) res.failures.push(`記録ボードのページ ${s}`);
    const rs = await page.evaluate((tid) => { const d = window.__drone, src = d.rpPickLatest(); return { id: src ? src.id : null, can: d.rpCanEnter(), ok: src ? d.rpStart(src) : false, tid }; }, F.trackId);
    res.notes.push(`再生: rpPickLatest=${rs.id} rpCanEnter=${rs.can} rpStart=${rs.ok}`);
    if (rs.id !== F.trackId) res.failures.push(`rpPickLatest が読み込んだ軌跡の行を返さない (${rs.id}, 期待 ${F.trackId})`);
    else if (!rs.ok) res.failures.push(`読み込んだ軌跡で rpStart が受け付けない (rpCanEnter=${rs.can})`);
    else {
      const on = await page.waitForFunction(() => window.__drone.rp.on && !window.__drone.rp.pending, null, { polling: 50, timeout: 30000 }).then(() => true, () => false);
      const b = await page.evaluate(() => { const rp = window.__drone.rp; return { on: rp.on, pending: rp.pending, err: rp.err, id: rp.data ? rp.data.id : null, n: rp.data ? rp.data.n : 0, dur: rp.dur }; });
      res.notes.push(`再生の組み立て: rp.on=${b.on} id=${b.id} 標本 ${b.n} 長さ ${round(b.dur, 2)}s err="${b.err}"`);
      if (!on) res.failures.push(`読み込んだ軌跡の再生が始まらない (rp.on=${b.on} pending=${b.pending} err=${b.err})`);
      else {
        if (b.id !== F.trackId || b.n !== F.n) res.failures.push(`再生しているのが読み込んだ軌跡でない (id=${b.id} 標本 ${b.n})`);
        if (!(Math.abs(b.dur - (F.n - 1) / 20) < 0.01)) res.failures.push(`再生の長さ ${b.dur}s (期待 ${(F.n - 1) / 20}s: 時刻のチャンネルの復元が違う)`);
        await page.evaluate(() => { const d = window.__drone; d.rpSeek(d.rp.dur / 2); });
        await waitFrames(page, 5);
        await page.evaluate(() => window.__drone.rpExit());
        await waitFrames(page, 3);
        if (await page.evaluate(() => window.__drone.rp.on)) res.failures.push('rpExit の後も rp.on=true');
      }
    }
    const e1 = await page.evaluate(() => ({ err: window.__drone.rec.err, last: window.__drone.rec.errLast }));
    if (e1.err > err0) res.failures.push(`記録ボード・再生で例外 (rec.err +${e1.err - err0}): ${e1.last}`);

    // (6) exRepeat (J / パッドの左スティック押し込み): 直前の指示の字幕を戻す。発言の記録 (ex.log)・点数・結果・減点は変えない
    if (!has.rep) { res.failures.push('__drone.exRepeat が無い'); return; }
    const rp1 = await page.evaluate(() => {
      const d = window.__drone, e = d.ex, snap = () => ({ log: e.log.length, score: e.score, res: e.res, faults: e.faults.length, armed: e.armed, say: e.say });
      const o = { pad10: (d.PAD_BTN.find((x) => x[0] === 10) || [])[1] || null };
      e.say = ''; o.none = d.exRepeat();
      d.exSay('QAの指示です。B地点へ移動してください'); const s0 = snap();
      e.cap.txt = ''; e.cap.t = 0;                                 // 字幕が消えた後
      o.ok = d.exRepeat(); o.cap = e.cap.txt; o.capT = e.cap.t; o.kind = e.cap.kind; const s1 = snap();
      e.cap.txt = ''; e.cap.t = 0; const had = d.keys.has('KeyJ');
      d.deskKeyDown('KeyJ', false); o.keyCap = e.cap.txt; if (!had) d.keys.delete('KeyJ'); const s2 = snap();
      o.rbOpened = d.rbOpen(); e.cap.txt = ''; o.busy = d.exRepeat(); o.busyCap = e.cap.txt; d.rbClose(true);
      o.s0 = s0; o.s1 = s1; o.s2 = s2; return o;
    });
    res.notes.push(`exRepeat: 指示なし=${rp1.none} / 指示の後=${rp1.ok} 字幕「${rp1.cap}」(${round(rp1.capT, 1)}s kind=${rp1.kind}) / J キー「${rp1.keyCap}」/ 記録ボード中=${rp1.busy} / ex.log ${rp1.s0.log}→${rp1.s1.log}→${rp1.s2.log} / パッド 10 → ${rp1.pad10}`);
    if (rp1.none !== false) res.failures.push('指示が無い時に exRepeat が true を返した');
    if (rp1.ok !== true || rp1.cap !== rp1.s0.say || !(rp1.capT > 0) || rp1.kind !== 0) res.failures.push(`exRepeat が直前の指示の字幕を戻さない (戻り値 ${rp1.ok} 字幕「${rp1.cap}」 t=${rp1.capT} kind=${rp1.kind})`);
    if (rp1.keyCap !== rp1.s0.say) res.failures.push(`deskKeyDown('KeyJ') で指示が戻らない (字幕「${rp1.keyCap}」)`);
    for (const [tag, s] of [['exRepeat', rp1.s1], ['J キー', rp1.s2]]) for (const k of ['log', 'score', 'res', 'faults', 'armed', 'say']) if (s[k] !== rp1.s0[k]) res.failures.push(`${tag} で ex.${k === 'log' ? 'log.length' : k === 'faults' ? 'faults.length' : k} が変わった (${rp1.s0[k]} → ${s[k]})`);
    if (!rp1.rbOpened) res.notes.push('⚠ 記録ボードが開けず、ボード中の exRepeat は確かめていない');
    else if (rp1.busy !== false || rp1.busyCap !== '') res.failures.push(`記録ボードを開いている間に exRepeat が働いた (戻り値 ${rp1.busy} 字幕「${rp1.busyCap}」)`);
    if (rp1.pad10 !== 'KeyJ') res.failures.push(`PAD_BTN の button 10 (左スティック押し込み) が KeyJ でない (${rp1.pad10})`);
  });
}

// ---------------------------------------------------------------- pace: 試験の時間の目安 (v1.7。HUD の「経過 / 制限」) と 字幕の大きさ (開始画面・?cap=・保存)
// 時間の目安は表示だけ (判定・得点・ex.log に触れない)。字幕は 標準 / 大 / 特大 のどれでも、どの行も板の幅に収まり、板の外に描かない
const CAP_LONG = [
  '不合格です。8の字飛行で設定された円の中心を含まずに周回', '不合格です。墜落（接地の衝撃が大きすぎます）', '不合格です。物件（パイロン等）への衝突', '不合格です。制限時間超過',
  '−5 次の移動地点まで継続的に機首が指示と異なる方向（四分円にわたり 45° 超）', '−5 指示と異なる手順・方向（回転が遅い（1回転 35 秒。目安は約20秒））', '−5 ホバリング及び着陸時に直径2mの円状区画から逸脱（接地点）',
  'お手本飛行を始めます', '減点区画に入りました', '指示した高度と明らかに異なる高度（+1.2 m）',
];
async function paceFeatures(page) {
  return page.evaluate(() => {
    const d = window.__drone, ver = (document.getElementById('ver') || {}).textContent || '';
    return { ver, ok: !!(d && typeof d.exPaceOf === 'function' && typeof d.exPace === 'function' && typeof d.capSizeSet === 'function' && typeof d.exCapLayout === 'function' && typeof d.exCapDraw === 'function' && document.getElementById('capsel')) };
  });
}
async function reopenWith(page, ctx, query) {
  await page.goto(`${ctx.baseUrl}/index.html${query ? '?' + query : ''}`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!document.querySelector('#modeGrid .mode') && !!window.__drone, null, { timeout: 30000 });
  return page.evaluate(() => ({ lv: window.__drone.capSize, sel: document.getElementById('capsel').value, ls: localStorage.getItem('mrdrone.capsize') }));
}
/** 1P のお手本を 1 回。走っている間 約 0.2 秒ごとに exPace() を読み、同じ同期区間で exPaceOf・HUD の描画の前後の試験の状態 (点数・減点・発言の記録・結果・経過) が変わらないことを確かめる */
async function paceDemo(page, disp) {
  // ex.log は exRestart でも消えない (直近 60 件を持ち越す) ので、この回の発言だけを比べるために、始める前の最後の行を印にする
  await page.evaluate((v) => { const d = window.__drone, L = d.ex.log; d.ex.disp = v; d.exApplyDisp(); window.__qaLogMark = L.length ? L[L.length - 1] : null; }, disp);
  let stop = false;
  const poll = (async () => {
    const S = [];
    while (!stop) {
      const s = await page.evaluate(() => {
        const d = window.__drone, e = d.ex, snap = () => JSON.stringify([e.score, e.faults.length, e.log.length, e.res, e.t, e.say, e.started, e.limit, e.cap.txt]);
        const b = snap(), p = d.exPace(), p2 = e.started && !e.res ? d.exPaceOf(e.t, e.limit) : null;
        let hud = 'ok'; try { d.exDrawHud(); } catch (er) { hud = String(er && er.message || er).slice(0, 80); }
        return { p, same: b === snap() && JSON.stringify(p) === JSON.stringify(p2 && !e.free ? p2 : p), hud, t: e.t, started: e.started, res: e.res, lim: e.limit };
      }).catch(() => null);
      if (s) S.push(s);
      await sleep(200);
    }
    return S;
  })();
  let r;
  try { r = await exDemoRun(page); } finally { stop = true; }
  const S = await poll;
  const fin = await page.evaluate(() => { const e = window.__drone.ex, m = window.__qaLogMark, i = m ? e.log.indexOf(m) : -1; return { score: e.score, res: e.res, log: e.log.slice(i + 1).map((l) => l.txt), logAll: e.log.length, faults: e.faults.map((f) => `${f.fail ? '不' : '-' + f.pts} ${f.name}`), after: window.__drone.exPace() }; });
  return { r, S, fin };
}
async function pace(ctx) {
  const res = newResult();
  return withPage(ctx, res, (c) => openWith(c, 'debug&cap=2'), async ({ page }) => {
    const f = await paceFeatures(page);
    if (!f.ok) { skipScenario(ctx, res, `時間の目安・字幕の大きさ (__drone.exPaceOf / capSizeSet / exCapLayout・#capsel) が無い版 (${f.ver})`); return; }
    // (a) ?cap=2 は受け付けるが保存しない / capSizeSet の範囲 / 開始画面の選択で保存
    const a = await page.evaluate(() => {
      const d = window.__drone, sel = document.getElementById('capsel');
      const o = { lv: d.capSize, sel: sel.value, ls: localStorage.getItem('mrdrone.capsize'), opts: Array.from(sel.options).map((x) => x.value + ':' + x.textContent), names: Array.from(d.CAP_SZ_NAME) };
      o.b3 = d.capSizeSet(3); o.bn = d.capSizeSet(-1); o.bx = d.capSizeSet('x'); o.be = d.capSizeSet(''); o.bf = d.capSizeSet(1.5); o.after = d.capSize;
      o.s0 = d.capSizeSet('0'); o.lv0 = d.capSize; o.sel0 = sel.value; o.ls0 = localStorage.getItem('mrdrone.capsize');
      sel.value = '1'; sel.dispatchEvent(new Event('change')); o.lvUi = d.capSize; o.lsUi = localStorage.getItem('mrdrone.capsize');
      return o;
    });
    res.notes.push(`(a) ?cap=2: capSize=${a.lv} #capsel=${a.sel} 保存=${a.ls} / 選択肢 ${a.opts.join(' ')} / capSizeSet(3, -1, 'x', '', 1.5)=${[a.b3, a.bn, a.bx, a.be, a.bf].join(',')} → ${a.after} / ('0')=${a.s0} → ${a.lv0} (#capsel ${a.sel0}・保存 ${a.ls0}) / 開始画面で「大」→ ${a.lvUi}・保存 ${a.lsUi}`);
    if (a.lv !== 2 || a.sel !== '2') res.failures.push(`(a) ?cap=2 で開いても capSize=${a.lv} #capsel="${a.sel}" (期待 2)`);
    if (a.ls !== null) res.failures.push(`(a) URL の ?cap=2 が保存された (mrdrone.capsize=${a.ls}。?wind= と同じく保存しない)`);
    if (a.opts.join('|') !== '0:標準|1:大|2:特大' || a.names.join('|') !== '標準|大|特大') res.failures.push(`(a) 字幕の大きさの選択肢が「標準・大・特大」でない: ${a.opts.join(' ')} / CAP_SZ_NAME=${a.names.join(',')}`);
    if ([a.b3, a.bn, a.bx, a.be, a.bf].some((v) => v !== false) || a.after !== 2) res.failures.push(`(a) capSizeSet が範囲外を受け付けた: ${[a.b3, a.bn, a.bx, a.be, a.bf].join(',')} → capSize=${a.after} (期待 false×5・2 のまま)`);
    if (a.s0 !== true || a.lv0 !== 0 || a.sel0 !== '0' || a.ls0 !== null) res.failures.push(`(a) capSizeSet('0') (保存なし): 戻り値 ${a.s0} capSize=${a.lv0} #capsel=${a.sel0} 保存=${a.ls0} (期待 true・0・"0"・null)`);
    if (a.lvUi !== 1 || a.lsUi !== '1') res.failures.push(`(a) 開始画面の #capsel を「大」にしても capSize=${a.lvUi} 保存=${a.lsUi} (期待 1・"1")`);

    // (b) 読み込み直し: 保存 → 復元 / 不正な ?cap= は無視して保存の値 / 正しい ?cap= は保存より優先 (保存は変えない)
    const b1 = await reopenWith(page, ctx, 'debug');
    const b2 = await reopenWith(page, ctx, 'debug&cap=9');
    const b3 = await reopenWith(page, ctx, 'debug&cap=x');
    const b4 = await reopenWith(page, ctx, 'debug&cap=0');
    res.notes.push(`(b) 読み込み直し: パラメータ無し → ${b1.lv} (#capsel ${b1.sel}) / ?cap=9 → ${b2.lv} / ?cap=x → ${b3.lv} / ?cap=0 → ${b4.lv} (保存 ${b4.ls})`);
    if (b1.lv !== 1 || b1.sel !== '1') res.failures.push(`(b) 保存した「大」が読み込み直しで戻らない (capSize=${b1.lv} #capsel=${b1.sel})`);
    if (b2.lv !== 1 || b3.lv !== 1) res.failures.push(`(b) 不正な ?cap= (9 / x) で保存の値 (1) にならない: ${b2.lv} / ${b3.lv}`);
    if (b4.lv !== 0 || b4.sel !== '0' || b4.ls !== '1') res.failures.push(`(b) ?cap=0 が保存より優先されない、または保存を書き換えた (capSize=${b4.lv} #capsel=${b4.sel} 保存=${b4.ls})`);

    // (c) 字幕の割り付け: 全ての指示文 + 長い字幕を本物のキャンバスで。どの行も幅 CAP_MAXW 以下・行数の上限以下・背景の中。描いた画素が板の外 (左右の端の列・背景より下) に出ない
    const c = await page.evaluate((long) => {
      const d = window.__drone, mc = document.createElement('canvas').getContext('2d'), W = d.CAP_MAXW, txts = d.EX_TXT.concat(long), out = { bad: [], px: [], H: [], lines: [], pix: [], mesh: [] };
      for (let lv = 0; lv <= 2; lv++) {
        const P = d.CAP_SZ[lv]; let minPx = 999, maxLines = 0;
        for (const t of txts) {
          const L = d.exCapLayout(t, lv);
          for (const ln of L.lines) { mc.font = 'bold ' + ln.px + 'px sans-serif'; const w = mc.measureText(ln.t).width; if (!(w <= W + 0.5) || !(ln.y >= 0) || !(ln.y + ln.px <= L.h) || !Number.isFinite(ln.px)) out.bad.push(`lv${lv} 「${ln.t}」 ${ln.px}px 幅 ${w.toFixed(0)} y ${ln.y}`); if (ln.px < minPx) minPx = ln.px; }
          if (L.lines.length > P.n || L.h > L.H || L.H !== 28 + P.n * P.lh) out.bad.push(`lv${lv} 「${t}」 ${L.lines.length} 行 h=${L.h} H=${L.H}`);
          if (L.lines.map((l) => l.t).join('').replace(/[ 　]/g, '') !== t.replace(/[ 　]/g, '')) out.bad.push(`lv${lv} 「${t}」 の文字が欠けた: ${L.lines.map((l) => l.t).join('|')}`);
          if (L.lines.length > maxLines) maxLines = L.lines.length;
        }
        out.px.push(minPx); out.lines.push(maxLines);
        d.capSizeSet(lv, false);
        for (const t of [long[4], d.EX_TXT[1], d.EX_TXT[17]]) {
          const L = d.exCapDraw(t, t === long[4] ? 1 : 0), cv = d.exCapCv, g = cv.getContext('2d'), im = g.getImageData(0, 0, cv.width, cv.height).data;
          let outside = 0, text = 0;
          for (let y = 0; y < cv.height; y++) for (let x = 0; x < cv.width; x++) { const i = (y * cv.width + x) * 4, al = im[i + 3]; if ((x === 0 || x === cv.width - 1 || y >= L.h) && al) outside++; if (al > 200 && im[i] > 200 && im[i + 1] > 150 && x > 30 && x < cv.width - 30 && y > 12 && y < L.h - 12) text++; }
          out.pix.push({ lv, t: t.slice(0, 10), H: cv.height, h: L.h, n: L.lines.length, outside, text });
        }
        out.H.push(d.exCapCv.height); out.mesh.push(+d.exCapMesh.scale.y.toFixed(4));
      }
      return out;
    }, CAP_LONG);
    Object.assign(res.metrics, { capMinPx0: c.px[0], capMinPx1: c.px[1], capMinPx2: c.px[2], capMaxLines0: c.lines[0], capMaxLines1: c.lines[1], capMaxLines2: c.lines[2], capCanvasH: c.H.join('/') });
    res.notes.push(`(c) 字幕 (標準/大/特大): キャンバスの高さ ${c.H.join(' / ')} px・板の縦の倍率 ${c.mesh.join(' / ')} / 最小の字 ${c.px.join(' / ')} px / 最大の行数 ${c.lines.join(' / ')} / 描いた例 ${c.pix.map((p) => `lv${p.lv}「${p.t}」${p.n}行 h=${p.h} 外=${p.outside} 字=${p.text}`).join(' ・ ')}`);
    for (const s of c.bad.slice(0, 6)) res.failures.push(`(c) 字幕の割り付けが板からはみ出す: ${s}`);
    if (c.bad.length > 6) res.failures.push(`(c) ほか ${c.bad.length - 6} 件`);
    if (c.H.join('/') !== '176/304/352') res.failures.push(`(c) 字幕のキャンバスの高さが ${c.H.join('/')} (期待 176/304/352)`);
    for (let i = 0; i < 3; i++) if (Math.abs(c.mesh[i] - c.H[i] / 176) > 1e-3) res.failures.push(`(c) 字幕の板の縦の倍率 ${c.mesh[i]} がキャンバスの高さ ${c.H[i]} と合わない (期待 ${round(c.H[i] / 176, 4)})`);
    for (const p of c.pix) { if (p.outside) res.failures.push(`(c) lv${p.lv}「${p.t}」: 板の外に ${p.outside} 画素を描いた`); if (!p.text) res.failures.push(`(c) lv${p.lv}「${p.t}」: 文字の画素が見つからない`); }
    if (!(c.px[1] >= c.px[0] && c.px[2] >= c.px[1])) res.failures.push(`(c) 大きくしたのに最小の字が小さくなった: ${c.px.join(' / ')}`);

    // (d) exPaceOf (純粋): 境界と不正な値
    const pd = await page.evaluate(() => {
      const d = window.__drone, P = d.exPaceOf, o = {};
      for (const [k, t, l] of [['z', 0, 480], ['n', 80.9, 180], ['w0', 143.99, 180], ['w1', 144, 180], ['lim', 180, 180], ['ov', 180.2, 180]]) { const p = P(t, l); o[k] = p ? p.st + ' ' + p.txt : null; }
      o.bad = [P(NaN, 480), P(10, 0), P(Infinity, 480), P('10', 480), P(10, undefined)].map((v) => v === null);
      o.warn = d.EX_PACE_WARN; o.before = d.exPace();
      return o;
    });
    res.notes.push(`(d) exPaceOf: 0/480 → ${pd.z} / 80.9/180 → ${pd.n} / 143.99 → ${pd.w0} / 144 → ${pd.w1} / 180 → ${pd.lim} / 180.2 → ${pd.ov} / 不正な値 → ${pd.bad.join(',')}`);
    const expP = { z: '0 経過 0:00 / 制限 8:00', n: '0 経過 1:20 / 制限 3:00', w0: '0 経過 2:23 / 制限 3:00', w1: '1 残りわずか 2:24 / 制限 3:00', lim: '1 残りわずか 3:00 / 制限 3:00', ov: '2 時間超過 3:01 / 制限 3:00' };
    for (const k of Object.keys(expP)) if (pd[k] !== expP[k]) res.failures.push(`(d) exPaceOf の ${k}: "${pd[k]}" (期待 "${expP[k]}")`);
    if (pd.bad.some((v) => !v)) res.failures.push(`(d) exPaceOf が不正な値で null を返さない: ${pd.bad.join(',')}`);
    if (pd.warn !== 0.8) res.failures.push(`(d) EX_PACE_WARN=${pd.warn} (期待 0.8 = 残り2割)`);
    if (pd.before !== null) res.failures.push(`(d) 試験の外で exPace() が null でない: ${JSON.stringify(pd.before)}`);

    // (e) 試験場で 1P のお手本を 2 回 (同じ乱数種): 補助表示 (目安を出す) と 本番表示 (出さない)。目安は進み、NaN なし、試験の状態に触れず、結果が同じ
    await page.evaluate(() => window.__drone.capSizeSet(2, false));   // 特大の字幕で試験を通す (本物の exCapUpdate)
    await startViaUi(page, 'exam');
    await waitReady(page, 2).catch((e) => { throw new Error(`試験場に入れない: ${firstLine(e)}`); });
    await waitFrames(page, 10);
    await page.evaluate((n) => window.__drone.exSetItem(n), EX_P);
    const it = await page.evaluate(() => ({ id: window.__drone.EX_ITEMS[window.__drone.ex.item].id, limit: window.__drone.ex.limit, a0: window.__drone.ex.attempt }));
    if (it.id !== '1P') throw new Error(`科目を 1P にできない (exSetItem(${EX_P}) 後 ${it.id})`);
    await qaFixedClock(page, 50);
    const A = await paceDemo(page, 1);
    const capAfter = await page.evaluate(() => { const d = window.__drone, m = d.exCapMesh; return { H: d.exCapCv.height, sy: m.scale.y, top: m.position.y + 0.45 * d.exCapCv.height / 1024, lv: d.capSize }; });
    await page.evaluate((a0) => { const d = window.__drone; d.exDemoStop(); d.ex.attempt = a0; }, it.a0);
    const B = await paceDemo(page, 0);
    await page.evaluate(() => { const d = window.__drone; d.ex.disp = 1; d.exApplyDisp(); });
    const ps = A.S.filter((s) => s.p), els = ps.map((s) => s.p.el);
    let mono = true; for (let i = 1; i < els.length; i++) if (els[i] < els[i - 1] - 1e-9) mono = false;
    const badTxt = ps.filter((s) => !/^経過 \d+:\d\d \/ 制限 3:00$/.test(s.p.txt) || !Number.isFinite(s.p.r) || s.p.lim !== it.limit || s.p.st !== 0 || Math.abs(s.p.el - s.t) > 1e-9);
    const notSame = A.S.concat(B.S).filter((s) => !s.same), hudErr = A.S.concat(B.S).filter((s) => s.hud !== 'ok');
    const nullWhenRun = A.S.filter((s) => s.started && !s.res && !s.p);
    Object.assign(res.metrics, { paceSamples: ps.length, paceElFirst: els.length ? round(els[0], 1) : null, paceElLast: els.length ? round(els[els.length - 1], 1) : null, paceLimit: it.limit, demoScoreA: A.fin.score, demoScoreB: B.fin.score, demoResA: A.fin.res, demoResB: B.fin.res });
    res.notes.push(`(e) 1P お手本 (補助表示): 目安の標本 ${ps.length} (経過 ${els.length ? round(els[0], 1) : '-'} → ${els.length ? round(els[els.length - 1], 1) : '-'} s / 制限 ${it.limit} s。例「${ps.length ? ps[ps.length - 1].p.txt : '-'}」) / 結果 res=${A.fin.res} ${A.fin.score} 点 減点 ${A.fin.faults.length} 件 / 終了後の exPace()=${JSON.stringify(A.fin.after)} / 字幕 特大: キャンバス ${capAfter.H} px・縦倍率 ${round(capAfter.sy, 3)}・上端 ${round(capAfter.top, 4)} m`);
    res.notes.push(`(e) 本番表示 (目安なし・同じ乱数種) の 2 回目: res=${B.fin.res} ${B.fin.score} 点 減点 ${B.fin.faults.length} 件 / 発言 ${A.fin.log.length}・${B.fin.log.length} 件 (ex.log 全体 ${A.fin.logAll}・${B.fin.logAll} 件)`);
    if (!A.r.done || A.fin.res !== 3) res.failures.push(`(e) お手本 (補助表示) が最後まで飛ばない、または結果が「お手本」でない (done=${A.r.done} res=${A.fin.res} ${A.r.failWhy})`);
    if (!B.r.done || B.fin.res !== 3) res.failures.push(`(e) お手本 (本番表示) が最後まで飛ばない、または結果が「お手本」でない (done=${B.r.done} res=${B.fin.res} ${B.r.failWhy})`);
    for (const [tag, r] of [['補助表示', A.r], ['本番表示', B.r]]) { if (r.w.nan) res.failures.push(`(e) ${tag}: 位置が NaN (${r.w.nan} フレーム)`); if (r.judgeErr) res.failures.push(`(e) ${tag}: 判定の例外 (ex.judgeErr=${r.judgeErr}): ${r.judgeLast}`); }
    if (ps.length < 5) res.failures.push(`(e) お手本の間に時間の目安がほとんど読めない (標本 ${ps.length}。exPace() が null のまま?)`);
    else if (!(els[els.length - 1] - els[0] >= 10)) res.failures.push(`(e) 時間の目安の経過が進まない (${round(els[0], 1)} → ${round(els[els.length - 1], 1)} s)`);
    if (!mono) res.failures.push(`(e) 時間の目安の経過が戻った: ${els.slice(0, 12).map((v) => round(v, 1)).join(', ')}`);
    if (badTxt.length) res.failures.push(`(e) 時間の目安の値・文面が違う (${badTxt.length} 件。例 ${JSON.stringify(badTxt[0])})`);
    if (nullWhenRun.length) res.failures.push(`(e) 試験中 (開始後・結果の前) に exPace() が null (${nullWhenRun.length} 件)`);
    if (notSame.length) res.failures.push(`(e) exPace / exPaceOf / exDrawHud の前後で試験の状態 (点数・減点・発言・結果・経過) が変わった、または exPace と exPaceOf が食い違う (${notSame.length} 件)`);
    if (hudErr.length) res.failures.push(`(e) 試験場の HUD の描画で例外: ${hudErr[0].hud}`);
    if (A.fin.after !== null || B.fin.after !== null) res.failures.push(`(e) 結果が出た後も exPace() が null でない`);
    if (capAfter.lv !== 2 || capAfter.H !== 352 || Math.abs(capAfter.sy - 2) > 1e-3) res.failures.push(`(e) 試験中の字幕 (特大) のキャンバス・板が違う: 大きさ ${capAfter.lv} キャンバス ${capAfter.H} 縦倍率 ${capAfter.sy} (期待 2・352・2)`);
    if (Math.abs(capAfter.top - (-0.34 + 0.45 * 176 / 1024)) > 1e-4) res.failures.push(`(e) XR 中の字幕の板の上端 ${round(capAfter.top, 4)} m が標準と違う (期待 ${round(-0.34 + 0.45 * 176 / 1024, 4)} m。上端を保って下へ伸ばす)`);
    if (A.fin.res === 3 && B.fin.res === 3) {
      if (A.fin.score !== B.fin.score || A.fin.faults.join('|') !== B.fin.faults.join('|')) res.failures.push(`(e) 目安あり (補助表示) と なし (本番表示) で同じ乱数種のお手本の得点・減点が違う: ${A.fin.score} 点 [${A.fin.faults.join(' / ')}] ・ ${B.fin.score} 点 [${B.fin.faults.join(' / ')}] (お手本が決定的でなくなった可能性もある)`);
      // ex.log は回をまたいで積み上がる (直近 60 件) ので、各回で増えた分だけを比べる。同じ乱数種のお手本なら、表示の違いで発言は変わらない
      if (A.fin.log.join('|') !== B.fin.log.join('|')) { const k = A.fin.log.findIndex((t, j) => t !== B.fin.log[j]); res.failures.push(`(e) 同じ乱数種のお手本で、その回の発言 (ex.log の増えた分) が違う: ${A.fin.log.length} 件 / ${B.fin.log.length} 件、${k + 1} 件目「${A.fin.log[k]}」/「${B.fin.log[k]}」`); }
    }
  });
}

// ---------------------------------------------------------------- section: 区間練習 (v1.7)。科目の 1 区間だけを、試験と同じ判定・指示で繰り返す。記録・ベスト・通し・助言には残さない
// 1P (ピルエット) と 2X (異常事態) の全区間をお手本で通し、もう一度 (左トリガー長押し / U / exRestartHold)・B で始める・切替 (K / 左Y長押し / パッド R3) を確かめる。
// 前後で本物の IndexedDB の行数・ベスト得点 (localStorage mrdrone.exbest*) が変わらず、最後の 1P の試験 (全体のお手本) が最初と同じ結果になる
const SEC_EXPECT = { '1P': ['離陸・ホバリング', 'ピルエット', '着陸'], '2X': ['離陸・ホバリング', '往復飛行', '異常事態・緊急着陸'] };
const SEC_SUBJ = [[EX_P, '1P'], [2, '2X']];   // EX_ITEMS[2] = 2X (二等 異常事態における飛行。位置安定 OFF)
async function secFeatures(page) {
  return page.evaluate(() => {
    const d = window.__drone, ver = (document.getElementById('ver') || {}).textContent || '';
    return { ver, ok: !!(d && ['exSecList', 'exSecPose', 'exSecCycle', 'exSecGo', 'exSecEnd', 'exYLong'].every((k) => typeof d[k] === 'function')) };
  });
}
/** 保存の中身: 本物の IndexedDB の行数・メモリの控え・ベスト得点 (localStorage)・記録の状態 */
async function secStore(page) {
  return page.evaluate(async () => {
    const d = window.__drone, r = d.rec, s = d.store;
    try { await d.storeOpen(); await s.chain; } catch (e) { /* 保存が使えない環境でも続ける (mode で分かる) */ }
    const o = { mode: s.mode, att: -1, trk: -1, nPut: s.nPut, memA: s.mem.a.size, memT: s.mem.t.size, rows: d.storeRows(d.prof.name).length, last: r.last ? r.last.id : null, lastDemo: r.lastDemo ? r.lastDemo.id : null, err: r.err, errLast: r.errLast, aborted: r.aborted, best: '' };
    if (s.mode === 'idb' && s.db) {
      const p = (q) => new Promise((ok, ng) => { q.onsuccess = () => ok(q.result); q.onerror = () => ng(q.error); });
      const tx = s.db.transaction(['attempts', 'tracks'], 'readonly');
      o.att = await p(tx.objectStore('attempts').count()); o.trk = await p(tx.objectStore('tracks').count());
    }
    const b = [];
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith('mrdrone.exbest')) b.push([k, localStorage.getItem(k)]); }
    o.best = JSON.stringify(b.sort((x, y) => (x[0] < y[0] ? -1 : 1)));
    return o;
  });
}
const secDiff = (a, b, keys) => keys.filter((k) => a[k] !== b[k]).map((k) => `${k}: ${a[k]} → ${b[k]}`);
const secState = (page) => page.evaluate(() => {
  const d = window.__drone, e = d.ex, s = e.sec;
  return { item: e.item, id: d.EX_ITEMS[e.item].id, sec: s ? { k: s.k, name: s.name, s0: s.s0, s1: s.s1, n: s.n, air: s.air, x: s.x, z: s.z, y: s.y, yaw: s.yaw, rep: s.rep } : null,
    nSteps: e.steps.length, lastK: e.steps.length ? e.steps[e.steps.length - 1].k : '', si: e.si, gap: e.gap, res: e.res, score: e.score, nf: e.faults.length, armed: e.armed, state: d.sim.state, mode: d.sim.mode, demo: e.demo,
    notice: e.notice, fade: d.fade.phase, hold: e.hold, free: e.free, lx: d.pos.x - e.ox, lz: d.pos.z - e.oz, h: d.pos.y - d.sim.groundY, yaw: d.sim.yaw, instr: d.exInstr() };
});
/** 全体の 1P のお手本 (exDemoRun) と、その回に増えた発言 (ex.log は回をまたいで残るので、始める前の最後の行を印にする) */
async function secFullDemo(page) {
  await page.evaluate(() => { const L = window.__drone.ex.log; window.__qaLogMark = L.length ? L[L.length - 1] : null; });
  const t0 = Date.now(), r = await exDemoRun(page);
  r.wall = (Date.now() - t0) / 1000;
  r.log = await page.evaluate(() => { const e = window.__drone.ex, m = window.__qaLogMark, i = m ? e.log.indexOf(m) : -1; return e.log.slice(i + 1).map((l) => l.txt); });
  r.score = await page.evaluate(() => window.__drone.ex.score);
  return r;
}
/** 今の区間をお手本 (A) で通す。結果 (res) が出るまで。XRフレームごとに NaN・通った手順・記録の有無を見る */
async function secDemo(page, capSimSec = 120) {
  const st = await page.evaluate(() => {
    const d = window.__drone, e = d.ex, L = e.log;
    window.__qaLogMark = L.length ? L[L.length - 1] : null;
    const w = window.__qaSec = { n: 0, nan: 0, nanAt: null, siMin: 99, siMax: -1, recOn: 0, ks: [] };
    window.__qaAfterXrFrame = () => {
      const p = d.pos; w.n++;
      if (!Number.isFinite(p.x + p.y + p.z) || !Number.isFinite(e.score) || !Number.isFinite(e.t)) { if (!w.nan++) w.nanAt = { t: d.sim.t, k: e.step ? e.step.k : '-' }; return; }
      if (e.si < w.siMin) w.siMin = e.si; if (e.si > w.siMax) w.siMax = e.si;
      if (d.rec.on && !d.rec.ended) w.recOn++;
      const k = e.step ? e.step.k : '-'; if (w.ks[w.ks.length - 1] !== k) w.ks.push(k);
    };
    const j0 = e.judgeErr; d.exDemoToggle(); const s = e.sec;
    return { t: d.sim.t, j0, mode: d.sim.mode, demo: e.demo, armed: e.armed, state: d.sim.state, si: e.si, gap: e.gap, lx: d.pos.x - e.ox, lz: d.pos.z - e.oz, h: d.pos.y - d.sim.groundY, yaw: d.sim.yaw,
      sec: s ? { k: s.k, name: s.name, s0: s.s0, s1: s.s1, n: s.n, air: s.air, x: s.x, z: s.z, y: s.y, yaw: s.yaw, rep: s.rep } : null };
  });
  const t0 = Date.now();
  const done = await page.waitForFunction(([t, cap]) => { const d = window.__drone; return d.ex.res !== 0 || d.sim.t > t + cap; }, [st.t, capSimSec], { polling: 100, timeout: 200000 }).then(() => true, () => false);
  await waitFrames(page, 3);
  const fin = await page.evaluate((j0) => {
    const d = window.__drone, e = d.ex, m = window.__qaLogMark, i = m ? e.log.indexOf(m) : -1, w = window.__qaSec;
    window.__qaAfterXrFrame = null;
    let hud = 'ok'; try { d.exDrawHud(); } catch (er) { hud = String(er && er.message || er).slice(0, 80); }
    const bd = d.exBoardData();
    return { w, res: e.res, failWhy: e.failWhy, score: e.score, nded: e.faults.filter((f) => !f.fail).length, faults: e.faults.map((f) => `${f.fail ? '不' : '-' + f.pts} ${f.name}`), si: e.si, nSteps: e.steps.length,
      lastK: e.steps.length ? e.steps[e.steps.length - 1].k : '', log: e.log.slice(i + 1).map((l) => l.txt), instr: d.exInstr(), bdSec: bd.sec, bdBest: bd.best, best: e.best, runN: e.run.n,
      judge: e.judgeErr - j0, judgeLast: e.judgeLast, recOn: !!(d.rec.on && !d.rec.ended), recCur: !!d.rec.cur, simT: d.sim.t, hud, say: e.say };
  }, st.j0);
  fin.simDur = fin.simT - st.t; fin.done = done && fin.res !== 0; fin.wall = (Date.now() - t0) / 1000;
  return { st, fin };
}
function secJudgeDemo(res, tag, D, name) {
  const { st, fin } = D, s = st.sec;
  res.notes.push(`${tag}: お手本 res=${fin.res} sim ${round(fin.simDur, 1)}s (${round(fin.wall, 0)}s) 手順 ${s ? s.s0 + '〜' + (s.s1 - 1) : '-'} [${fin.w.ks.join('→')}] 区間の減点 ${100 - fin.score} 点 ${fin.nded} 件 / 発言 ${fin.log.join(' / ')}`);
  if (!s || s.name !== name) { res.failures.push(`${tag}: お手本の開始時の区間が「${s ? s.name : 'なし'}」(期待「${name}」)`); return; }
  if (st.mode !== 0 || !st.demo || !st.armed) res.failures.push(`${tag}: お手本を始められない (mode=${st.mode} demo=${st.demo} armed=${st.armed})`);
  if (s.air) {
    const dp = Math.hypot(st.lx - s.x, st.lz - s.z), dh = Math.abs(st.h - s.y), dy = Math.abs(st.yaw - s.yaw);
    if (st.state !== 2 || st.si !== s.s0 - 1 || !(st.gap > 0) || dp > 1e-6 || dh > 1e-6 || dy > 1e-9) res.failures.push(`${tag}: 区間の始まりに置かれない (state=${st.state} 手順 ${st.si} (期待 ${s.s0 - 1}) gap=${st.gap} 位置のずれ ${round(dp, 4)} m 高度のずれ ${round(dh, 4)} m 機首のずれ ${round(dy, 5)})`);
  } else if (st.state !== 0 || st.si !== 0) res.failures.push(`${tag}: 離陸の区間が地上の待機から始まらない (state=${st.state} 手順 ${st.si})`);
  if (!fin.done || fin.res !== 3) res.failures.push(`${tag}: お手本が区間の終わりまで飛ばない (res=${fin.res} ${fin.failWhy} sim ${round(fin.simDur, 1)}s 手順 ${fin.si}/${fin.nSteps} [${fin.w.ks.join('→')}])`);
  if (fin.w.nan) res.failures.push(`${tag}: 位置・点数が NaN (${fin.w.nan} フレーム。最初 ${JSON.stringify(fin.w.nanAt)})`);
  if (fin.judge) res.failures.push(`${tag}: 判定の例外 (ex.judgeErr +${fin.judge}): ${fin.judgeLast}`);
  if (fin.w.recOn || fin.recOn || fin.recCur) res.failures.push(`${tag}: 区間練習なのに記録が始まった (記録中のフレーム ${fin.w.recOn} rec.on=${fin.recOn} rec.cur=${fin.recCur})`);
  if (fin.w.siMin < (s.air ? s.s0 - 1 : 0)) res.failures.push(`${tag}: 区間より前の手順 ${fin.w.siMin} を飛んだ (区間は ${s.s0} から)`);
  if (fin.res === 3) {
    if (fin.si !== fin.nSteps - 1 || fin.w.siMax !== fin.nSteps - 1) res.failures.push(`${tag}: 区間の最後の手順まで進まずに終わった (手順 ${fin.si} 最大 ${fin.w.siMax} / ${fin.nSteps})`);
    if (s.k < s.n - 1 ? fin.nSteps !== s.s1 : fin.lastK !== 'land') res.failures.push(`${tag}: 区間の後の手順が残っている、または最後の区間が着陸で終わらない (手順 ${fin.nSteps} 区間の終わり ${s.s1} 最後 ${fin.lastK})`);
    const L = fin.log, want0 = 'お手本飛行を始めます';
    if (L[0] !== want0 || (s.air && L[1] !== '区間練習を始めます。' + name) || L[L.length - 1] !== '区間練習を終わります' || L.length < 3) res.failures.push(`${tag}: 試験員の発言が違う: ${L.join(' / ')} (期待: ${want0}${s.air ? ' / 区間練習を始めます。' + name : ''} / 区間の指示 … / 区間練習を終わります)`);
    if (L.some((t) => t === '試験終了です' || t === 'お手本飛行を終わります' || /^不合格/.test(t))) res.failures.push(`${tag}: 区間練習で試験の終わりの発言が出た: ${L.join(' / ')}`);
    if (!fin.instr[1].includes(`区間の減点 ${100 - fin.score} 点（${fin.nded} 件）`) || !fin.instr[1].includes('もう一度')) res.failures.push(`${tag}: 区間の結果の表示が違う:「${fin.instr.join(' | ')}」(期待「区間の減点 ${100 - fin.score} 点（${fin.nded} 件）… もう一度」)`);
  }
  if (fin.bdSec !== name || fin.bdBest !== -1 || fin.best !== -1 || fin.runN !== 0) res.failures.push(`${tag}: 掲示板・ベスト・通しが区間練習の扱いでない (掲示板の区間「${fin.bdSec}」 best=${fin.bdBest} ex.best=${fin.best} 通し ${fin.runN})`);
  if (fin.hud !== 'ok') res.failures.push(`${tag}: HUD の描画で例外: ${fin.hud}`);
}
/** もう一度: how = 'trigger' (XR 左トリガー長押し) / 'key' (U = パッドの LB) / 'call' (exRestartHold) */
async function secAgain(page, how) {
  const b = await page.evaluate(() => { const e = window.__drone.ex; e.notice = ''; return e.sec ? { k: e.sec.k, name: e.sec.name, rep: e.sec.rep } : null; });
  let fired = true;
  if (how === 'trigger') {
    await page.evaluate(() => window.__xrdev.controllers.left.updateButtonValue('trigger', 1));
    fired = await page.waitForFunction(() => /^もう一度|^やり直し/.test(window.__drone.ex.notice), null, { polling: 30, timeout: 8000 }).then(() => true, () => false);
    await page.evaluate(() => window.__xrdev.controllers.left.updateButtonValue('trigger', 0));
    await waitFrames(page, 3);
  } else if (how === 'key') await page.evaluate(() => { const d = window.__drone, had = d.keys.has('KeyU'); d.deskKeyDown('KeyU', false); if (!had) d.keys.delete('KeyU'); });
  else await page.evaluate(() => window.__drone.exRestartHold());
  return { b, a: await secState(page), fired };
}
function secJudgeAgain(res, tag, how, R) {
  const { b, a, fired } = R, s = a.sec;
  res.notes.push(`${tag}: もう一度 (${how}) → 区間 ${s ? s.k + 1 + ' ' + s.name : 'なし'} ${s ? s.rep : '-'} 回目 手順 ${a.si} gap=${round(a.gap, 2)} state=${a.state} 「${a.notice}」`);
  if (!fired) { res.failures.push(`${tag}: 左トリガー長押しでもう一度にならない (知らせ「${a.notice}」)`); return; }
  if (!b || !s || s.k !== b.k || s.name !== b.name) { res.failures.push(`${tag}: もう一度で区間が変わった (${b ? b.name : 'なし'} → ${s ? s.name : 'なし'})`); return; }
  if (s.rep !== b.rep + 1) res.failures.push(`${tag}: もう一度の回数が ${b.rep} → ${s.rep} (期待 +1)`);
  if (a.mode !== 1 || a.demo || a.res !== 0 || a.score !== 100 || a.nf !== 0 || !a.armed) res.failures.push(`${tag}: もう一度の後が手動・始動済み・減点なしの区間の始まりでない (mode=${a.mode} demo=${a.demo} res=${a.res} ${a.score} 点 減点 ${a.nf} armed=${a.armed})`);
  if (s.air) {
    if (a.state !== 2 || a.si < s.s0 - 1 || a.si > s.s0 || Math.hypot(a.lx - s.x, a.lz - s.z) > 0.5 || Math.abs(a.h - s.y) > 0.5) res.failures.push(`${tag}: もう一度で区間の始まり (空中) に置かれない (state=${a.state} 手順 ${a.si} (期待 ${s.s0 - 1}) 位置 ${round(a.lx, 2)},${round(a.lz, 2)} 高度 ${round(a.h, 2)} 期待 ${s.x},${s.z} ${s.y})`);
    if (a.si === s.s0 - 1 && (!(a.gap > 0) || a.instr[1] !== '指示をお待ちください（その場で止まったまま）')) res.failures.push(`${tag}: もう一度の後、最初の指示を待つ表示でない (gap=${a.gap}「${a.instr.join(' | ')}」)`);
  } else if (a.state !== 0 || a.si !== 0) res.failures.push(`${tag}: 離陸の区間のもう一度が地上の待機でない (state=${a.state} 手順 ${a.si})`);
  // 最後の区間は切り捨てない (s1 = 手順の数)。2X は緊急事態が起きるまで手順の最後が goto (緊急事態で emg→goto→land に差し替わる) なので、最後の手順の種類では見ない
  if (a.nSteps !== s.s1) res.failures.push(`${tag}: もう一度の後の手順の数 ${a.nSteps} (区間の終わり ${s.s1} 最後 ${a.lastK})`);
  if (a.notice !== 'もう一度：' + s.name) res.failures.push(`${tag}: もう一度の知らせ「${a.notice}」(期待「もう一度：${s.name}」)`);
}
async function section(ctx) {
  const res = newResult(), T0 = Date.now();
  return withPage(ctx, res, (c) => openWith(c, 'debug'), async ({ page }) => {
    const f = await secFeatures(page);
    if (!f.ok) { skipScenario(ctx, res, `区間練習 (__drone.exSecList / exSecCycle / exSecGo …) が無い版 (${f.ver})`); return; }
    await startViaUi(page, 'exam');
    await waitReady(page, 2).catch((e) => { throw new Error(`試験場に入れない: ${firstLine(e)}`); });
    await waitFrames(page, 10);
    await page.evaluate((n) => { const d = window.__drone; if (d.sim.mode !== 1) d.exDemoStop(); d.exSetItem(n); }, EX_P);
    const it = await page.evaluate(() => ({ id: window.__drone.EX_ITEMS[window.__drone.ex.item].id, a0: window.__drone.ex.attempt }));
    if (it.id !== '1P') throw new Error(`科目を 1P にできない (exSetItem(${EX_P}) 後 ${it.id})`);
    await qaFixedClock(page, 50);
    const S00 = await secStore(page);

    // (a) 最初に全体の 1P のお手本 (この乱数種の結果を覚える。最後に同じ乱数種でもう一度飛ばして比べる)
    const base = await secFullDemo(page);
    const S0 = await secStore(page);
    res.notes.push(`(a) 全体の 1P お手本: res=${base.res} ${base.score} 点 減点 ${base.faults.length} 件 sim ${round(base.simDur, 1)}s (${round(base.wall, 0)}s) 手順 ${base.w.steps.join('→')} / 保存 ${S0.mode} 要約 ${S0.att} 軌跡 ${S0.trk}`);
    if (!base.done || base.res !== 3) throw new Error(`全体の 1P のお手本が終わらない (res=${base.res} ${base.failWhy})`);
    if (S0.lastDemo === S00.lastDemo) res.failures.push('(a) 全体のお手本の記録 (rec.lastDemo) が作られない');
    if (S0.mode !== 'idb') res.notes.push(`⚠ 保存が IndexedDB でない (store.mode=${S0.mode})。メモリの控えで比べる`);
    await page.evaluate(() => window.__drone.exDemoStop());

    // (b) 切替: パッドの右スティック押し込み (button 11) の割り当て / K / XR の左Y長押し (1 秒) / exSecCycle で一巡 / フリー練習では区間なし
    const cb = await page.evaluate(() => {
      const d = window.__drone, fn = (d.PAD_BTN.find((x) => x[0] === 11) || [])[1], pad = () => (typeof fn === 'function' ? fn() : fn), o = { padExam: pad() };
      o.names = d.exSecList(d.ex.item, d.ex.steps).map((q) => q.name); o.full = d.ex.steps.length;
      const had = d.keys.has('KeyK'); d.deskKeyDown('KeyK', false); if (!had) d.keys.delete('KeyK');
      o.k = d.ex.sec ? d.ex.sec.k : null; o.notice = d.ex.notice; o.instr = d.exInstr(); o.nSteps = d.ex.steps.length; o.armed = d.ex.armed; o.state = d.sim.state;
      return o;
    });
    res.notes.push(`(b) 1P の区間: ${cb.names.join(' / ')} (全体 ${cb.full} 手順) / パッド button 11 → ${cb.padExam} / K → 区間 ${cb.k}「${cb.notice}」「${cb.instr.join(' | ')}」`);
    if (cb.names.join('|') !== SEC_EXPECT['1P'].join('|')) res.failures.push(`(b) 1P の区間が「${cb.names.join(' / ')}」(期待「${SEC_EXPECT['1P'].join(' / ')}」)`);
    if (cb.padExam !== 'KeyK') res.failures.push(`(b) 判定のある科目でパッドの button 11 (右スティック押し込み) が KeyK でない (${cb.padExam})`);
    if (cb.k !== 0 || cb.notice !== '区間練習 1/3：離陸・ホバリング（Bで開始）' || cb.instr[0] !== '区間練習：離陸・ホバリング' || !/^B=開始/.test(cb.instr[1])) res.failures.push(`(b) K で区間 1 にならない、または表示が違う (区間 ${cb.k}「${cb.notice}」「${cb.instr.join(' | ')}」)`);
    if (cb.nSteps !== 3 || cb.armed || cb.state !== 0) res.failures.push(`(b) 区間 1 (離陸・ホバリング) の手順が ${cb.nSteps} (期待 3: 待機・離陸・ホバリング)、または停止していない (armed=${cb.armed} state=${cb.state})`);
    await page.evaluate(() => window.__xrdev.controllers.left.updateButtonValue('y-button', 1));
    const yl = await page.waitForFunction(() => /^区間練習 2\//.test(window.__drone.ex.notice), null, { polling: 30, timeout: 8000 }).then(() => true, () => false);
    await page.evaluate(() => window.__xrdev.controllers.left.updateButtonValue('y-button', 0));
    await waitFrames(page, 6);
    const y = await secState(page);
    res.notes.push(`(b) 左Y長押し → ${y.id} 区間 ${y.sec ? y.sec.k + 1 + ' ' + y.sec.name : 'なし'}「${y.notice}」暗転 ${y.fade}`);
    if (!yl || !y.sec || y.sec.k !== 1 || y.item !== EX_P || y.fade !== 0 || y.notice !== '区間練習 2/3：ピルエット（Bで開始）') res.failures.push(`(b) XR の左Y長押しで次の区間 (ピルエット) にならない、または離した時に科目が変わった (${y.id} 区間 ${y.sec ? y.sec.k : 'なし'}「${y.notice}」暗転 ${y.fade})`);
    const cy = await page.evaluate((item) => {
      const d = window.__drone, o = {};
      o.c3 = d.exSecCycle(); o.k3 = d.ex.sec ? d.ex.sec.k : null; o.c4 = d.exSecCycle(); o.k4 = d.ex.sec ? d.ex.sec.k : null; o.notice4 = d.ex.notice; o.n4 = d.ex.steps.length; o.last4 = d.ex.steps[d.ex.steps.length - 1].k;
      d.exSetItem(6); const fn = (d.PAD_BTN.find((x) => x[0] === 11) || [])[1]; o.padFree = typeof fn === 'function' ? fn() : fn; o.h0 = d.ex.hold; o.cFree = d.exSecCycle(); d.exYLong(); o.h1 = d.ex.hold; o.secFree = d.ex.sec; d.exYLong();
      d.exSetItem(item); o.c5 = d.exSecCycle(); o.k5 = d.ex.sec ? d.ex.sec.k : null;
      return o;
    }, EX_P).catch((e) => ({ err: firstLine(e) }));
    if (cy.err) throw new Error(`(b) 区間の切替で例外: ${cy.err}`);
    res.notes.push(`(b) exSecCycle: → 区間 ${cy.k3} → ${cy.k4 === null ? '全体' : cy.k4}「${cy.notice4}」(${cy.n4} 手順 最後 ${cy.last4}) / フリー練習: パッド button 11 → ${cy.padFree} exSecCycle=${cy.cFree} 左Y長押し = 位置安定 ${cy.h0} → ${cy.h1}`);
    if (!cy.c3 || cy.k3 !== 2 || !cy.c4 || cy.k4 !== null || cy.notice4 !== '一等 ピルエットホバリング（全体）' || cy.last4 !== 'land' || cy.n4 !== cb.full) res.failures.push(`(b) 最後の区間の次が全体 (試験) に戻らない (区間 ${cy.k3} → ${cy.k4}「${cy.notice4}」${cy.n4} 手順 最後 ${cy.last4}、期待 ${cb.full} 手順)`);
    if (cy.padFree !== 'Space' || cy.cFree !== false || cy.secFree !== null || cy.h1 === cy.h0) res.failures.push(`(b) フリー練習の扱いが変わった (パッド button 11 → ${cy.padFree}、exSecCycle=${cy.cFree}、区間 ${JSON.stringify(cy.secFree)}、左Y長押しで位置安定 ${cy.h0} → ${cy.h1})`);
    if (!cy.c5 || cy.k5 !== 0) res.failures.push(`(b) 1P に戻して区間 1 にできない (exSecCycle=${cy.c5} 区間 ${cy.k5})`);

    // (c) 2 科目の全区間: お手本で区間の終わりまで → もう一度 → 次の区間。1P の着陸は手動で降ろし、2X の往復飛行は B で始める
    let baseWall = base.wall, skipped = 0;
    const left = () => 285 - (Date.now() - T0) / 1000;   // シナリオの上限 (5 分) までの残り [s]
    for (const [item, id] of SEC_SUBJ) {
      let names = cb.names;   // 区間の一覧は全体の計画から (区間を選ぶと後の手順を切り捨てるので、選ぶ前に読む)
      if (item !== EX_P) names = await page.evaluate((n) => { const d = window.__drone; d.exSetItem(n); const L = d.exSecList(d.ex.item, d.ex.steps).map((q) => q.name); d.exSecCycle(); return L; }, item);
      const s0 = await secState(page);
      if (s0.id !== id || !s0.sec || s0.sec.k !== 0) { res.failures.push(`(c) ${id} の区間 1 にできない (${s0.id} 区間 ${s0.sec ? s0.sec.k : 'なし'})`); continue; }
      if (names.join('|') !== SEC_EXPECT[id].join('|')) res.failures.push(`(c) ${id} の区間が「${names.join(' / ')}」(期待「${SEC_EXPECT[id].join(' / ')}」)`);
      for (let k = 0; k < SEC_EXPECT[id].length; k++) {
        const name = SEC_EXPECT[id][k], tag = `(c) ${id} 区間 ${k + 1}「${name}」`;
        const cur = await secState(page);
        if (!cur.sec || cur.sec.k !== k) { res.failures.push(`${tag}: 区間 ${k + 1} になっていない (${cur.sec ? cur.sec.k + 1 : 'なし'})`); break; }
        if (left() < baseWall * 1.6 + 60) { skipped++; res.notes.push(`⚠ ${tag}: 時間の上限が近いので省略 (残り ${round(left(), 0)}s)`); }
        else {
          if (id === '2X' && k === 1) {   // B (右手) で始める: 空中の区間はその場へ置いて始動済み
            await pressBtn(page, 'right', 'b-button');
            const b = await secState(page), q = b.sec;
            res.notes.push(`${tag}: B → state=${b.state} armed=${b.armed} 手順 ${b.si} 位置 ${round(b.lx, 2)},${round(b.lz, 2)} 高度 ${round(b.h, 2)} ${q ? q.rep : '-'} 回目「${b.instr.join(' | ')}」`);
            if (!q || b.state !== 2 || !b.armed || b.si < q.s0 - 1 || b.si > q.s0 || q.rep !== 1 || Math.hypot(b.lx - q.x, b.lz - q.z) > 0.5 || Math.abs(b.h - q.y) > 0.5) res.failures.push(`${tag}: B で区間の始まり (空中・始動済み) から始まらない (state=${b.state} armed=${b.armed} 手順 ${b.si} 回目 ${q ? q.rep : '-'})`);
            await page.evaluate(() => window.__drone.exResetDrone());
          }
          const D = await secDemo(page);
          baseWall = Math.max(baseWall, D.fin.wall * (45 / Math.max(5, D.fin.simDur)));
          secJudgeDemo(res, tag, D, name);
          Object.assign(res.metrics, { [`sec${id}_${k + 1}_sim`]: round(D.fin.simDur, 1), [`sec${id}_${k + 1}_ded`]: 100 - D.fin.score });
        }
        const how = id === '1P' && k === 2 ? 'trigger' : id === '2X' && k === 1 ? 'key' : 'call';
        secJudgeAgain(res, tag, how, await secAgain(page, how));
        if (id === '1P' && k === 2) {
          // 手動で着陸 (採点される回)。最初の指示の前に表示の確かめのための減点を 1 つ入れ、指示の後に左スティック下で降ろす。結果は出るが何も残さない
          const m0 = await page.evaluate(() => { const d = window.__drone, e = d.ex, q = e.sec; const fv = d.exFault(5, 'QAの減点', '区間練習の表示の確認'); return { ok: !!fv, s0: q ? q.s0 : -1, t: d.sim.t }; });
          await page.waitForFunction((s0) => { const e = window.__drone.ex; return e.si >= s0 || e.res !== 0; }, m0.s0, { polling: 50, timeout: 30000 }).catch(() => {});
          await stickXr(page, 'left', 0, 0.8);
          const ended = await page.waitForFunction((t) => window.__drone.ex.res !== 0 || window.__drone.sim.t > t + 40, m0.t, { polling: 100, timeout: 90000 }).then(() => true, () => false);
          await stickXr(page, 'left', 0, 0);
          await waitFrames(page, 3);
          const m = await page.evaluate(() => {
            const d = window.__drone, e = d.ex, bd = d.exBoardData();
            return { res: e.res, failWhy: e.failWhy, score: e.score, nded: e.faults.filter((x) => !x.fail).length, faults: e.faults.map((x) => `${x.fail ? '不' : '-' + x.pts} ${x.name}`), instr: d.exInstr(), txId: d.exTxId(), TX: { SEC_END: d.TX.SEC_END, FAIL: d.TX.FAIL }, say: e.say, best: e.best, bdBest: bd.best, bdSec: bd.sec, runN: e.run.n, recOn: !!(d.rec.on && !d.rec.ended), recCur: !!d.rec.cur, armed: e.armed, state: d.sim.state, rep: e.sec ? e.sec.rep : -1 };
          });
          res.notes.push(`(c) 1P 着陸 (手動): res=${m.res} ${m.failWhy} 区間の減点 ${100 - m.score} 点 [${m.faults.join(' / ')}]「${m.instr.join(' | ')}」掲示板 best=${m.bdBest}`);
          if (!m0.ok) res.failures.push('(c) 1P 着陸 (手動): exFault が減点を返さない (区間練習の始まりで判定が止まっている?)');
          if (!ended || (m.res !== 1 && m.res !== 2)) res.failures.push(`(c) 1P 着陸 (手動): 着陸して止めても区間の結果が出ない (res=${m.res} state=${m.state} armed=${m.armed})`);
          else {
            if (m.res === 1 && (m.txId !== m.TX.SEC_END || m.say !== '区間練習を終わります')) res.failures.push(`(c) 1P 着陸 (手動): 終わりの発言・字幕が区間練習のものでない (「${m.say}」 txId=${m.txId})`);
            if (!(100 - m.score >= 5) || !(m.nded >= 1) || !m.instr[1].includes(`区間の減点 ${100 - m.score} 点（${m.nded} 件）`)) res.failures.push(`(c) 1P 着陸 (手動): 区間の減点の表示が違う「${m.instr.join(' | ')}」(${100 - m.score} 点 ${m.nded} 件)`);
            if (m.res === 1 && /試験終了|合格/.test(m.instr.join(''))) res.failures.push(`(c) 1P 着陸 (手動): 区間練習で合否・試験終了を出した「${m.instr.join(' | ')}」`);
          }
          if (m.res === 0) await page.evaluate(() => window.__drone.exResetDrone());   // 終わらなかった時も、次の科目へ進めるように止める
          if (m.best !== -1 || m.bdBest !== -1 || m.bdSec !== '着陸' || m.runN !== 0 || m.recOn || m.recCur) res.failures.push(`(c) 1P 着陸 (手動): 記録・ベスト・通しに残る扱い (ex.best=${m.best} 掲示板 best=${m.bdBest} 区間「${m.bdSec}」 通し ${m.runN} rec.on=${m.recOn} rec.cur=${m.recCur})`);
        } else await page.evaluate(() => window.__drone.exResetDrone());   // (試験のための近道: 着陸・停止の状態にする。本来は降ろしてモーターを止める)
        const nx = await page.evaluate(() => { const d = window.__drone, ok = d.exSecCycle(); return { ok, k: d.ex.sec ? d.ex.sec.k : null, notice: d.ex.notice }; });
        const wantK = k + 1 < SEC_EXPECT[id].length ? k + 1 : null;
        if (!nx.ok || nx.k !== wantK) res.failures.push(`${tag}: 次の区間へ切り替わらない (exSecCycle=${nx.ok} 区間 ${nx.k} 期待 ${wantK}「${nx.notice}」)`);
      }
    }
    // (d) 区間を選んだまま Y 短押し = 次の科目 (暗転して全体に戻る)。区間練習の間に何も保存されていない
    const yc = await page.evaluate(() => { const d = window.__drone; d.exSecCycle(); return { k: d.ex.sec ? d.ex.sec.k : null, item: d.ex.item }; });
    await pressBtn(page, 'left', 'y-button');
    const ys = await page.waitForFunction((i) => window.__drone.ex.item !== i && window.__drone.fade.phase === 0, yc.item, { polling: 50, timeout: 20000 }).then(() => true, () => false);
    const y2 = await secState(page);
    res.notes.push(`(d) 区間 ${yc.k} を選んだまま Y 短押し → ${y2.id} 区間 ${y2.sec ? y2.sec.name : 'なし (全体)'}`);
    if (yc.k !== 0 || !ys || y2.item !== (yc.item + 1) % 7 || y2.sec !== null) res.failures.push(`(d) 区間練習の中の Y 短押しで次の科目の全体にならない (区間 ${yc.k} → 科目 ${y2.id} 区間 ${y2.sec ? y2.sec.name : 'なし'})`);
    const S1 = await secStore(page);
    const d1 = secDiff(S0, S1, ['att', 'trk', 'nPut', 'memA', 'memT', 'rows', 'last', 'lastDemo', 'err', 'aborted', 'best']);
    res.notes.push(`(d) 保存 (区間練習の前 → 後): 要約 ${S0.att}→${S1.att} 軌跡 ${S0.trk}→${S1.trk} 書き込み ${S0.nPut}→${S1.nPut} ベスト ${S1.best} / rec.err ${S0.err}→${S1.err}`);
    if (d1.length) res.failures.push(`(d) 区間練習で保存・記録が変わった: ${d1.join(' / ')}${S1.err !== S0.err ? ' (' + S1.errLast + ')' : ''}`);
    Object.assign(res.metrics, { secSkipped: skipped, secBaseScore: base.score, secIdbAttempts: S1.att });

    // (e) 全体の試験に戻す: 最初と同じ乱数種の 1P のお手本が同じ結果 (区間練習が試験を変えていない)
    await page.evaluate(([n, a0]) => { const d = window.__drone; if (d.sim.mode !== 1) d.exDemoStop(); d.exSetItem(n); d.ex.attempt = a0; }, [EX_P, it.a0]);
    if (left() < baseWall * 1.3 + 10) { res.notes.push(`⚠ (e) 時間の上限が近いので最後の全体のお手本を省略 (残り ${round(left(), 0)}s)`); return; }
    const fin = await secFullDemo(page);
    const S2 = await secStore(page);
    res.notes.push(`(e) 最後の全体の 1P お手本: res=${fin.res} ${fin.score} 点 [${fin.faults.join(' / ')}] 手順 ${fin.w.steps.join('→')} / 発言 ${fin.log.length} 件 (最初 ${base.log.length} 件)`);
    if (!fin.done || fin.res !== 3) res.failures.push(`(e) 最後の全体のお手本が終わらない (res=${fin.res} ${fin.failWhy})`);
    else {
      if (fin.score !== base.score || fin.faults.join('|') !== base.faults.join('|')) res.failures.push(`(e) 同じ乱数種の全体のお手本の結果が最初と違う: ${base.score} 点 [${base.faults.join(' / ')}] → ${fin.score} 点 [${fin.faults.join(' / ')}]`);
      if (fin.log.join('|') !== base.log.join('|')) res.failures.push(`(e) 同じ乱数種の全体のお手本の発言が最初と違う: ${base.log.join(' / ')} → ${fin.log.join(' / ')}`);
      if (fin.log.some((t) => /区間/.test(t))) res.failures.push(`(e) 全体の試験に区間練習の発言が出た: ${fin.log.join(' / ')}`);
      if (fin.w.steps.join('→') !== base.w.steps.join('→')) res.failures.push(`(e) 全体のお手本の手順が最初と違う: ${base.w.steps.join('→')} → ${fin.w.steps.join('→')}`);
    }
    if (fin.w.nan) res.failures.push(`(e) 全体のお手本で位置が NaN (${fin.w.nan} フレーム)`);
    if (fin.judgeErr) res.failures.push(`(e) 判定の例外 (ex.judgeErr=${fin.judgeErr}): ${fin.judgeLast}`);
    if (S2.lastDemo === S1.lastDemo) res.failures.push('(e) 全体のお手本の記録 (rec.lastDemo) が作られない (区間練習の後に試験の記録が止まった?)');
    const d2 = secDiff(S0, S2, ['att', 'trk', 'nPut', 'rows', 'last', 'err', 'best']);
    if (d2.length) res.failures.push(`(e) 保存・記録が最初と変わった: ${d2.join(' / ')}${S2.err !== S0.err ? ' (' + S2.errLast + ')' : ''}`);
  });
}

// ---------------------------------------------------------------- robust — 壊れた保存・おかしな URL・キーの連打・入退場の繰り返しで、例外・NaN・止まった状態・資源の増加が無いか
/** 決まった種の乱数 (mulberry32) */
const robRng = (seed) => () => { seed = (seed + 0x6D2B79F5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/** recNameClean と同じ整形 (保存の行の受験者名を合わせるため) */
const robNameClean = (s) => { let a = Array.from(String(s).replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, ' ').replace(/\s+/g, ' ').trim()); if (a.length > 16) a = a.slice(0, 16); return a.join('').trim() || 'ゲスト'; };
const ROB_XSS = '<img src=x onerror=window.__qaXss=1><svg onload=window.__qaXss=2>';
const ROB_NAME_A = '\u0007QA‮乱\u0000' + 'あ😀'.repeat(20000);
/** 壊れた保存の2通り。A = 型違い・巨大・JSON の断片 (保存の行は「欠けた項目」程度)、B = __proto__・範囲外・HTML (保存の行も悪意のある形) */
function robSeedData(v, now) {
  if (v === 'A') {
    const P = robNameClean(ROB_NAME_A);
    return {
      prof: P,
      ls: { 'mrdrone.comfort': 'maybe', 'mrdrone.wind': 'NaN', 'mrdrone.capsize': '-1', 'mrdrone.sticks': '3', 'mrdrone.pilotname': ROB_NAME_A,
        'mrdrone.exbest': '{"1P":', ['mrdrone.exbest:' + P]: '[1,2,3]', 'mrdrone.diag.last': '{"text":12,"verdict":{}}', 'mrdrone.room': 'x'.repeat(100000) + ROB_XSS, 'mrdrone.mode': '__proto__' },
      att: [
        { id: 'qa-m1', ts: now - 9000, item: 4, profile: P },                                                                 // 点数・結果・時間が無い
        { id: 'qa-m2', ts: now - 8000, item: 0, profile: P, result: 'pass', score: '95', dur: '12', faults: 'x', advice: null, hasTrack: true },   // 型違い・軌跡の行は壊れている
        { id: 'qa-m3', ts: 'yesterday', item: 1, profile: P },                                                               // ts が数でない (読まない)
        { id: 'qa-m4', ts: now - 7000, item: 99, profile: P },                                                               // 科目が範囲外 (読まない)
        { id: 77, ts: now - 6000, item: 0, profile: P },                                                                     // id が文字列でない (読まない)
      ],
      trk: [{ id: 'qa-m2', n: 5 }],
    };
  }
  return {
    prof: '__proto__',
    ls: { 'mrdrone.comfort': 'null', 'mrdrone.wind': '[3]', 'mrdrone.capsize': '1e3', 'mrdrone.sticks': '1e0', 'mrdrone.pilotname': '__proto__',
      'mrdrone.exbest': '{"__proto__":{"polluted":1,"1P":99},"1P":1e308,"2X":-50,"1H":"77","3P":null}', 'mrdrone.exbest:__proto__': '{"constructor":{"prototype":{"polluted":1}},"1P":150}',
      'mrdrone.diag.last': JSON.stringify({ text: ROB_XSS, verdict: [ROB_XSS], at: 12345 }), 'mrdrone.room': ROB_XSS, 'mrdrone.mode': 'watch' },
    att: [{ id: 'qa-h1', ts: now - 5000, item: 4, profile: '__proto__', result: 'fail', why: 'x', score: 50, dur: -1e9, faults: [null, { f: 1 }, 'x'], metrics: { stops: 5, T: 'x', pir: { T: NaN } }, hasTrack: true, scale: {}, world: 'mr', wind: 99, advice: [null] }],
    trk: [{ id: 'qa-h1', n: 1e9, ev: { n: 3 }, info: null, q: 'abc' }],
  };
}
/** 同じオリジンのページ (アイコンの画像) で localStorage と IndexedDB 'mrdrone' (attempts / tracks) に壊れた値を入れておく */
async function robSeed(page, baseUrl, S) {
  await page.goto(`${baseUrl}/icon-192.png`, { waitUntil: 'load' });   // 同じオリジンの軽いページ (index.html を動かさずに保存へ書く)
  return page.evaluate(async (s) => {
    localStorage.clear();
    let lsN = 0; for (const [k, v] of Object.entries(s.ls)) { try { localStorage.setItem(k, v); lsN++; } catch (e) { /* 容量超過 */ } }
    const p = (r) => new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
    const req = indexedDB.open('mrdrone', 1);
    req.onupgradeneeded = () => { const db = req.result; db.createObjectStore('attempts', { keyPath: 'id' }).createIndex('profile', 'profile', { unique: false }); db.createObjectStore('tracks', { keyPath: 'id' }); };
    const db = await p(req);
    const tx = db.transaction(['attempts', 'tracks'], 'readwrite');
    for (const r of s.att) tx.objectStore('attempts').put(r);
    for (const r of s.trk) tx.objectStore('tracks').put(r);
    await new Promise((ok, ng) => { tx.oncomplete = ok; tx.onerror = () => ng(tx.error); });
    db.close();
    return { lsN, att: s.att.length, trk: s.trk.length };
  }, S);
}
/** PCプレビューの window の rAF に渡す時刻を固定の刻みにする (__qaDeskClock.on の間)。同じフレームの複数のコールバックには同じ時刻 */
function installDeskClock() {
  const C = window.__qaDeskClock = { on: false, t: 0, step: 50, real: -1 };
  const orig = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => orig((t) => { if (C.on) { if (t !== C.real) { C.real = t; C.t += C.step; } cb(C.t); } else cb(t); });
}
async function robOpen(ctx, query, { seed = null, desktop = false } = {}) {
  const q = await newQaPage(ctx.browser, ctx.injectPath, ctx.track);
  if (desktop) { await q.page.addInitScript(installDesktopPads); await q.page.addInitScript(installDeskClock); }
  if (seed) q.seeded = await robSeed(q.page, ctx.baseUrl, seed);
  await q.page.goto(`${ctx.baseUrl}/index.html?${query}`, { waitUntil: 'load' });
  await q.page.waitForFunction(() => !!document.querySelector('#modeGrid .mode') && !!window.__drone, null, { timeout: 30000 });
  return q;
}
/** 開始画面の設定・入力欄・注入・汚染の様子 */
const robStartState = (page) => page.evaluate(() => {
  const d = window.__drone, $ = (id) => document.getElementById(id), st = $('start');
  const nm = $('pilotname'), rm = $('room'), cap = $('capsel'), cf = $('comfortsel');
  const cps = (s) => Array.from(s || '').length;
  let best = null; try { best = d.exBestAll ? Object.values(d.exBestAll()) : null; } catch (e) { best = 'err ' + e.message; }
  return {
    startVis: !!st && !st.classList.contains('hidden') && getComputedStyle(st).display !== 'none', cards: document.querySelectorAll('#modeGrid .mode').length,
    stick: $('stickmode') && $('stickmode').value, wind: $('windsel') && $('windsel').value, windDef: String(d.C.EX_WIND_DEFAULT), exWind: d.ex.wind,
    cap: cap ? cap.value : null, comfort: cf ? cf.checked : null, comfortOn: d.comfort ? d.comfort.on : null,
    name: nm ? nm.value : null, nameCp: nm ? cps(nm.value) : -1, prof: d.prof ? d.prof.name : null, profCp: d.prof ? cps(d.prof.name) : -1,
    room: rm ? rm.value : null, roomLen: rm ? rm.value.length : -1,
    xss: window.__qaXss || 0, onerr: document.querySelectorAll('[onerror],[onload]').length, imgs: document.querySelectorAll('img').length,
    proto: ({}).polluted !== undefined || Object.prototype.hasOwnProperty('1P'), best, storeMode: d.store ? d.store.mode : null,
    rows: d.storeRows ? d.storeRows(d.prof.name).length : null, recErr: d.rec ? d.rec.err : 0, recErrLast: d.rec ? d.rec.errLast : '',
    v18: typeof d.hapticEv === 'function',   // v1.8 候補 (振動あり) 以降: 記録の行の修復 (recSanitize。非公開) で 点数・結果の無い行を捨てる
  };
});
const ROB_CTL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/;
function robJudgeStart(res, tag, s, { defaults = true } = {}) {
  res.notes.push(`${tag}: 開始画面 ${s.startVis ? '表示' : '非表示'} カード ${s.cards} / スティック ${s.stick} 風 ${s.wind} (既定 ${s.windDef}) 字幕 ${s.cap} 快適 ${s.comfort} / 名前 ${s.nameCp} 字「${String(s.name).slice(0, 20)}」受験者「${String(s.prof).slice(0, 20)}」/ ルーム ${s.roomLen} 字 / ベスト ${JSON.stringify(s.best)} / 保存 ${s.storeMode} 行 ${s.rows} / rec.err ${s.recErr}`);
  if (!s.startVis || !s.cards) res.failures.push(`${tag}: 開始画面が出ない (表示=${s.startVis} カード ${s.cards})`);
  if (s.xss || s.onerr) res.failures.push(`${tag}: 保存・URL の文字列が HTML として入った (__qaXss=${s.xss} onerror/onload の要素 ${s.onerr})`);
  if (s.proto) res.failures.push(`${tag}: Object.prototype が汚染された (__proto__ の保存値)`);
  if (s.nameCp > 16 || s.profCp > 16 || ROB_CTL.test(s.name || '') || ROB_CTL.test(s.prof || '')) res.failures.push(`${tag}: 受験者名が整形されていない (${s.nameCp} / ${s.profCp} 字、制御文字 ${ROB_CTL.test(s.prof || '')})`);
  if (s.roomLen > 40) res.failures.push(`${tag}: ルーム名が 40 文字を超える (${s.roomLen})`);
  if (!Array.isArray(s.best) || s.best.some((v) => !Number.isFinite(v) || v < 0 || v > 100)) res.failures.push(`${tag}: ベスト得点が範囲 [0,100] の外・数でない: ${JSON.stringify(s.best)}`);
  if (defaults) {
    if (s.stick !== '2') res.failures.push(`${tag}: スティックのモードが既定 (2) に戻らない: ${s.stick}`);
    if (s.wind !== s.windDef || String(s.exWind) !== s.windDef) res.failures.push(`${tag}: 風が既定 (${s.windDef}) に戻らない: 選択 ${s.wind} ex.wind=${s.exWind}`);
    if (s.cap !== null && s.cap !== '0') res.failures.push(`${tag}: 字幕の大きさが既定 (0) に戻らない: ${s.cap}`);
    if (s.comfort !== null && (s.comfort !== true || s.comfortOn !== true)) res.failures.push(`${tag}: 快適モードが既定 (ON) に戻らない: ${s.comfort}/${s.comfortOn}`);
  }
}
/** 記録ボードを開いて描かせ、直近の記録の再生を試み (壊れた軌跡なら知らせで終わる)、閉じる。wait = フレーム待ち */
async function robBoardPoke(page, wait) {
  await page.evaluate(() => { const d = window.__drone; if (!d.rb.open) d.rbOpen(); });
  await wait(40);
  const o = await page.evaluate(() => { const d = window.__drone; const can = d.rpCanEnter(), src = d.rpPickLatest(); return { open: d.rb.open, can, src: src ? String(src.id) : null, ok: can && src ? d.rpStart(src) : false }; });
  if (o.ok) {
    await page.waitForFunction(() => !window.__drone.rp.pending, null, { polling: 50, timeout: 20000 }).catch(() => {});
    await wait(10);
  }
  const x = await page.evaluate(() => { const d = window.__drone, r = { on: d.rp.on, pending: d.rp.pending, err: d.rp.err, notice: d.ex.notice }; if (d.rp.on) d.rpExit(); if (d.rb.open) d.rbClose(); return r; });
  await wait(5);
  return { ...o, ...x };
}

async function robust(ctx) {
  const res = newResult(), T0 = Date.now(), cur = ctx.key !== 'ref';
  const partSkip = (why) => { res.notes.push(`${cur ? '' : 'スキップ: '}${why}`); if (cur) res.failures.push(`機能が見つからない: ${why} (現在の版では失敗にする)`); };
  const now = Date.now();

  // ---- 1A. 壊れた保存 (型違い・巨大・断片) → XR で 試験場 → 記録ボード・再生 → 自然 → MR
  const SA = robSeedData('A', now);
  await withPage(ctx, res, (c) => robOpen(c, 'debug', { seed: SA }), async (q) => {
    const { page } = q;
    res.notes.push(`1A: 保存に入れた値 localStorage ${q.seeded.lsN} 件 / attempts ${q.seeded.att} 行 / tracks ${q.seeded.trk} 行`);
    await page.waitForFunction(() => { const s = window.__drone.store; return !s || s.mode !== 'init'; }, null, { timeout: 10000 }).catch(() => {});
    await sleep(300);
    const s = await robStartState(page);
    robJudgeStart(res, '1A', s);
    if (s.prof !== SA.prof) res.notes.push(`1A: 受験者名の整形が想定と違う (想定「${SA.prof}」/ 実際「${s.prof}」) → 保存の行は表示されない`);
    else if (s.storeMode === 'idb') {
      // ts・科目・id が不正な 3 行は捨てる。点数・結果の無い qa-m1 は v1.8 候補以降 (recSanitize) は捨てるので 1 行 (qa-m2 を直した行)、それより前 (v1.6-rc など) は 2 行
      const want = s.v18 ? 1 : 2;
      if (s.rows === want) res.notes.push(`1A: 読み込めた要約 ${s.rows} 行 (想定どおり。${s.v18 ? '点数・結果の無い行も捨てる版' : '旧版: 欠けた項目の 2 行を読む'})`);
      else if (s.rows === 1 || s.rows === 2) res.notes.push(`1A: 読み込めた要約 ${s.rows} 行 (この版の想定は ${want} 行。1〜2 行は許容: 点数・結果の無い行を捨てるかどうかの違い)`);
      else res.notes.push(`⚠ 1A: 読み込めた要約が ${s.rows} 行 (想定 1〜2 行: ts・科目・id が不正な 3 行は捨てる。点数・結果の無い行は v1.8 候補以降は捨てる)`);
    }
    const e0 = s.recErr;
    await startViaUi(page, 'exam');
    await waitReady(page, 2).catch((e) => { throw new Error(`1A: 試験場に入れない: ${firstLine(e)}`); });
    await qaFixedClock(page, 50);
    const bp = await robBoardPoke(page, (n) => waitFrames(page, n));
    res.notes.push(`1A: 記録ボード → 再生の元 ${bp.src} rpStart=${bp.ok} → rp.on=${bp.on} err「${bp.err}」知らせ「${bp.notice}」`);
    if (bp.on || bp.pending) res.failures.push(`1A: 壊れた軌跡の再生が終わらない (rp.on=${bp.on} pending=${bp.pending})`);
    for (const w of [1, 0]) {
      const ok = await page.evaluate((t) => window.__drone.vrRequestWorld(t), w);
      if (!ok) throw new Error(`1A: vrRequestWorld(${w}) が拒否された`);
      await waitReady(page, w).catch((e) => { throw new Error(`1A: ワールド ${w} に入れない: ${firstLine(e)}`); });
      await waitFrames(page, 20);
    }
    const e1 = await page.evaluate(() => ({ n: window.__drone.rec.err, last: window.__drone.rec.errLast, nan: !Number.isFinite(window.__drone.pos.x + window.__drone.pos.y + window.__drone.pos.z) }));
    res.metrics.r1aRecErr = e1.n - e0;
    if (e1.n > e0) res.failures.push(`1A: 欠けた項目の保存の行で記録の処理に例外 (rec.err +${e1.n - e0}): ${e1.last}`);
    if (e1.nan) res.failures.push('1A: 機体の位置が NaN');
  });

  // ---- 1B. 悪意のある保存 (__proto__・範囲外・HTML) → PCプレビュー (MR) → 試験場 → 記録ボード・再生
  const SB = robSeedData('B', now);
  await withPage(ctx, res, (c) => robOpen(c, 'debug', { seed: SB, desktop: true }), async (q) => {
    const { page } = q;
    await page.waitForFunction(() => { const s = window.__drone.store; return !s || s.mode !== 'init'; }, null, { timeout: 10000 }).catch(() => {});
    await sleep(300);
    const s = await robStartState(page);
    robJudgeStart(res, '1B', s);
    const card = await page.evaluate(() => { const c = document.getElementById('diagCard'); return c ? { shown: !c.hidden && getComputedStyle(c).display !== 'none', html: c.querySelectorAll('img,[onerror],[onload]').length > 0, text: c.textContent.slice(0, 80) } : null; });
    res.notes.push(`1B: 前回の診断カード ${card ? (card.shown ? '表示' : '非表示') : 'なし'} ${card ? '「' + card.text.replace(/\s+/g, ' ') + '」' : ''}`);
    if (card && card.html) res.failures.push('1B: 前回の診断の保存値が HTML としてカードに入った');
    const e0 = s.recErr;
    await page.evaluate(() => { const c = document.getElementById('diagCard'); const b = c && Array.from(c.querySelectorAll('button')).find((x) => x.textContent === '閉じる'); if (b) b.click(); });
    await page.click('#modeGrid .mode[data-mode="mr"]');
    await page.waitForSelector('#btn:not([disabled])', { timeout: 10000 });
    await page.click('#btn');
    const started = await page.waitForFunction(() => document.getElementById('start').classList.contains('hidden') && window.__drone.placed, null, { polling: 100, timeout: 20000 }).then(() => true, () => false);
    if (!started) throw new Error('1B: PCプレビューを開始できない');
    await page.evaluate(() => { const C = window.__qaDeskClock; if (C) { C.t = performance.now(); C.on = true; } });
    await rafFrames(page, 10);
    if (!(await page.evaluate(() => window.__drone.vrRequestWorld(2)))) throw new Error('1B: vrRequestWorld(2) が拒否された');
    await page.waitForFunction(() => { const d = window.__drone; return d.world.id === 2 && d.fade.phase === 0; }, null, { polling: 100, timeout: 30000 }).catch((e) => { throw new Error(`1B: PCプレビューで試験場に入れない: ${firstLine(e)}`); });
    const bp = await robBoardPoke(page, (n) => rafFrames(page, n));
    res.notes.push(`1B: 記録ボード → 再生の元 ${bp.src} rpStart=${bp.ok} → rp.on=${bp.on} err「${bp.err}」知らせ「${bp.notice}」`);
    if (bp.on || bp.pending) res.failures.push(`1B: 壊れた軌跡の再生が終わらない (rp.on=${bp.on} pending=${bp.pending})`);
    const e1 = await page.evaluate(() => ({ n: window.__drone.rec.err, last: window.__drone.rec.errLast }));
    res.metrics.r1bRecErr = e1.n - e0;
    // 悪意のある行 (faults に null・metrics.stops が配列でない) は記録ボードの描画で例外になりうる (rbJob の try で数えるだけ)。失敗にはせず注意として出す
    if (e1.n > e0) res.notes.push(`⚠ 1B: 悪意のある保存の行で記録ボードの処理に例外 (rec.err +${e1.n - e0}, 捕捉済み): ${e1.last}`);
  });

  // ---- 2. おかしな URL パラメータ (アプリが読むもの全部)
  const big = encodeURIComponent('漢字😀‮'.repeat(120));   // URL 全体を 16KB 未満に (テスト用サーバーのヘッダー上限。超えると読み込みが終わらない)
  const xss = encodeURIComponent(ROB_XSS);
  const U = [
    ['2a 開始画面', `debug&name=${big}${xss}&room=${xss}${big}&sticks=NaN&wind=-1&cap=1e309&comfort=%00&padaxes=99,-99,NaN,1e9&pad=${xss}&voice=${xss}&sway=-1&peerhost=${xss}&peerport=NaN&peerpath=%E0%A4%A&peersecure=-1&peerice=${xss}&diag=${xss}`, true],
    ['2b 開始の指定', `debug&mode=${xss}&world=%ED%A0%80${xss}&name=__proto__&room=&wind=&cap=&sticks=&comfort=&padaxes=&mode=exam`, false],
  ];
  for (const [tag, query, onStart] of U) {
    await withPage(ctx, res, (c) => openWith(c, query), async ({ page }) => {
      await sleep(onStart ? 500 : 3000);
      const s = await robStartState(page);
      const xr = await page.evaluate(() => window.__drone.renderer.xr.isPresenting);
      if (onStart) robJudgeStart(res, tag, s, { defaults: true });
      else {
        res.notes.push(`${tag}: 開始画面 ${s.startVis ? '表示' : '非表示'} XR提示 ${xr} 受験者「${s.prof}」`);
        if (s.xss || s.onerr) res.failures.push(`${tag}: URL の文字列が HTML として入った (__qaXss=${s.xss} onerror/onload ${s.onerr})`);
        if (s.proto) res.failures.push(`${tag}: Object.prototype が汚染された`);
      }
      if (onStart) {
        const exp = new URLSearchParams(query).get('room').slice(0, 40);
        if (s.room !== exp) res.failures.push(`${tag}: ルーム名の欄が URL の値 (先頭 40 文字) をそのまま表示しない: 「${String(s.room).slice(0, 40)}」`);
        const pad = await page.evaluate(() => { const d = window.__drone; return d.pad ? JSON.stringify(d.pad.map) : null; });
        if (pad !== null) { res.notes.push(`${tag}: ?padaxes=99,-99,NaN,1e9 → pad.map=${pad}`); if (pad !== JSON.stringify([{ i: 0, s: 1 }, { i: 1, s: 1 }, { i: 2, s: 1 }, { i: 3, s: 1 }])) res.failures.push(`${tag}: 不正な ?padaxes が既定の並びにならない: ${pad}`); }
      }
    });
  }

  // ---- 3. PCプレビューの試験場でキーの連打 (固定の種) → Esc の連打で正常に戻る → 1P のお手本が最初と同じ結果
  await withPage(ctx, res, (c) => robOpen(c, 'debug', { desktop: true }), async ({ page }) => {
    await page.click('#modeGrid .mode[data-mode="exam"]');
    await page.waitForSelector('#btn:not([disabled])', { timeout: 10000 });
    await page.click('#btn');
    await page.waitForFunction(() => { const d = window.__drone; return document.getElementById('start').classList.contains('hidden') && d.placed && d.world.id === 2 && d.fade.phase === 0; }, null, { polling: 100, timeout: 30000 })
      .catch((e) => { throw new Error(`3: PCプレビューで試験場に入れない: ${firstLine(e)}`); });
    await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); const C = window.__qaDeskClock; C.t = performance.now(); C.on = true; });
    await rafFrames(page, 5);
    const base0 = await page.evaluate((n) => { const d = window.__drone; if (d.sim.mode !== 1) d.exDemoStop(); d.exSetItem(n); return { a0: d.ex.attempt, w0: d.ex.wind, disp0: d.ex.disp, id: d.EX_ITEMS[d.ex.item].id }; }, EX_P);
    if (base0.id !== '1P') throw new Error(`3: 科目を 1P にできない (${base0.id})`);
    const demo = async () => { const r = await exDemoRun(page); r.score = await page.evaluate(() => window.__drone.ex.score); await page.evaluate(() => window.__drone.exDemoStop()); await rafFrames(page, 3); return r; };
    // 連打の前のお手本は飛ばさない (時間の節約): 連打の後に、ここで覚えた乱数種 (ex.attempt)・風・表示に戻して 1P のお手本を飛ばし、既知の結果 (お手本・100 点) と比べる
    // 毎フレームの監視: 位置・速度・機首・点数の NaN
    await page.evaluate(() => {
      const d = window.__drone, m = window.__qaRob = { on: true, n: 0, nan: 0, at: null };
      const f = () => { if (!m.on) return; m.n++; const v = [d.pos.x, d.pos.y, d.pos.z, d.vel.x, d.vel.y, d.vel.z, d.sim.yaw, d.ex.score, d.ex.t]; if (v.some((x) => !Number.isFinite(x)) && !m.nan++) m.at = { t: d.sim.t, v: v.map(String) }; requestAnimationFrame(f); };
      requestAnimationFrame(f);
    });
    const KEYS = ['KeyK', 'KeyU', 'KeyJ', 'KeyP', 'KeyB', 'Escape', 'Backspace', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Digit1', 'Digit2', 'Digit3',
      'KeyM', 'KeyT', 'KeyH', 'KeyG', 'KeyY', 'KeyC', 'KeyE', 'KeyQ', 'KeyO', 'KeyR', 'KeyW', 'KeyA', 'KeyS', 'KeyD', 'Comma', 'Period', 'BracketLeft', 'BracketRight'];   // Enter (終了メニューの「終了」) と N (ワールドの切替) は除く
    const rnd = robRng(20261207), e0 = await page.evaluate(() => window.__drone.rec.err);
    const t0 = await page.evaluate(() => window.__drone.sim.t), w0 = Date.now(), held = new Map(), cnt = { press: 0, hold: 0, macro: 0, rp: 0, board: 0 };
    for (let i = 0; ; i++) {
      const st = await page.evaluate(() => ({ t: window.__drone.sim.t, start: !document.getElementById('start').classList.contains('hidden') }));
      if (st.start) throw new Error(`3: 連打の途中で開始画面に戻った (${i} 回目)`);
      if (st.t - t0 >= 10 || Date.now() - w0 > 40000) break;
      for (const [k, left] of held) { if (left <= 0) { await page.keyboard.up(k); held.delete(k); } else held.set(k, left - 1); }
      const r = rnd();
      if (r < 0.08) {
        cnt.macro++;
        const m = Math.floor(rnd() * 4);
        if (m === 0) { await page.keyboard.press('KeyU'); await page.keyboard.press('KeyB'); cnt.board++; }          // やり直し → 記録ボード
        else if (m === 1) { const ok = await page.evaluate(() => { const d = window.__drone; if (d.xit && d.xit.open && d.xitClose) d.xitClose(); if (!d.rpCanEnter()) return false; return d.rpStart(d.rpPickLatest() || d.rec.lastDemo); }); if (ok) cnt.rp++; }   // 再生
        else if (m === 2) await page.keyboard.press('KeyY');                                                          // 科目の切替
        else await page.keyboard.press('KeyK');                                                                       // 区間の切替
      } else if (r < 0.25) { const k = KEYS[Math.floor(rnd() * KEYS.length)]; if (!held.has(k)) { await page.keyboard.down(k); held.set(k, 1 + Math.floor(rnd() * 6)); cnt.hold++; } }
      else { await page.keyboard.press(KEYS[Math.floor(rnd() * KEYS.length)]); cnt.press++; }
      await rafFrames(page, 1 + Math.floor(rnd() * 3));
    }
    for (const k of held.keys()) await page.keyboard.up(k);
    const tB = await page.evaluate(() => window.__drone.sim.t);
    res.notes.push(`3: 連打 sim ${round(tB - t0, 1)}s (${round((Date.now() - w0) / 1000, 0)}s): 押す ${cnt.press} 押しっぱなし ${cnt.hold} まとめ操作 ${cnt.macro} (記録ボード ${cnt.board} 再生 ${cnt.rp})`);
    await page.waitForFunction(() => !window.__drone.rp.pending, null, { polling: 50, timeout: 20000 }).catch(() => {});
    for (let i = 0; i < 6; i++) { await page.keyboard.press('Escape'); await rafFrames(page, 3); }
    await rafFrames(page, 5);
    const Z = await page.evaluate(() => {
      const d = window.__drone, m = window.__qaRob; m.on = false;
      return { rb: d.rb.open, rp: d.rp.on, pend: d.rp.pending, xit: d.xit.open, start: !document.getElementById('start').classList.contains('hidden'), world: d.world.id, fade: d.fade.phase, keys: Array.from(d.keys || []),
        fin: [d.pos.x, d.pos.y, d.pos.z, d.vel.x, d.vel.y, d.vel.z].every(Number.isFinite), n: m.n, nan: m.nan, at: m.at, err: d.rec.err, errLast: d.rec.errLast, judge: d.ex.judgeErr, judgeLast: d.ex.judgeLast };
    });
    res.notes.push(`3: Esc の連打の後: 記録ボード ${Z.rb} 再生 ${Z.rp}/${Z.pend} 終了メニュー ${Z.xit} 開始画面 ${Z.start} ワールド ${Z.world} 押下中 [${Z.keys.join(',')}] / 監視 ${Z.n} フレーム NaN ${Z.nan}`);
    if (Z.nan) res.failures.push(`3: 連打中に位置・速度・点数が NaN (${Z.nan} フレーム。最初 ${JSON.stringify(Z.at)})`);
    if (!Z.fin) res.failures.push('3: 連打の後の位置・速度が NaN');
    if (Z.rb || Z.rp || Z.pend || Z.xit) res.failures.push(`3: Esc の連打で元に戻らない (記録ボード ${Z.rb} 再生 ${Z.rp} 組み立て中 ${Z.pend} 終了メニュー ${Z.xit})`);
    if (Z.start || Z.world !== 2) res.failures.push(`3: 連打で試験場から出た (開始画面 ${Z.start} ワールド ${Z.world})`);
    if (Z.keys.length) res.failures.push(`3: キーを離した後も押下中のキーが残る: ${Z.keys.join(',')}`);
    if (Z.err > e0) res.failures.push(`3: 連打中に記録の処理で例外 (rec.err +${Z.err - e0}): ${Z.errLast}`);
    if (Z.judge) res.failures.push(`3: 連打中に判定の例外 (ex.judgeErr ${Z.judge}): ${Z.judgeLast}`);
    // 同じ乱数種・同じ設定に戻して、もう一度 1P のお手本
    await page.waitForFunction(() => window.__drone.fade.phase === 0, null, { polling: 50, timeout: 20000 }).catch(() => {});
    // exSetItem は着陸中 (sim.state === 0 = ST_LANDED。__drone は定数を出さない) でないと何もしない。連打の後は区間練習の空中の区間 (exRestartHold → exSecGo で空中に置く) や
    // 飛行中のことがあるので、暗転が明けて着陸するまで待ち (最大 15 秒)、それでも飛んでいれば exResetDrone で H に戻して止める (section と同じ試験のための近道)
    await page.evaluate(() => { const d = window.__drone; if (d.sim.mode !== 1) d.exDemoStop(); d.exRestartHold(); });
    await page.waitForFunction(() => window.__drone.fade.phase === 0, null, { polling: 50, timeout: 15000 }).catch(() => {});
    let land = await page.evaluate(() => ({ state: window.__drone.sim.state, sec: !!window.__drone.ex.sec }));
    if (land.state !== 0) {
      const ok = await page.waitForFunction(() => window.__drone.sim.state === 0 && window.__drone.fade.phase === 0, null, { polling: 50, timeout: land.state === 3 ? 15000 : 3000 }).then(() => true, () => false);   // 3 = ST_LANDING (降りている途中) だけ長く待つ
      if (!ok) { await page.evaluate(() => window.__drone.exResetDrone()); await rafFrames(page, 3); }
      res.notes.push(`3: 連打の後、もう一度の後も着陸していなかった (state=${land.state} 区間=${land.sec}) → ${ok ? '着陸を待った' : 'exResetDrone で H に戻して止めた'}`);
      land = await page.evaluate(() => ({ state: window.__drone.sim.state, sec: !!window.__drone.ex.sec }));
    }
    const rs = await page.evaluate(([n, b]) => {
      const d = window.__drone;
      d.exSetItem(n); d.ex.attempt = b.a0; d.exSetWind(b.w0, false);
      return { id: d.EX_ITEMS[d.ex.item].id, state: d.sim.state, sec: !!d.ex.sec, disp: d.ex.disp, fade: d.fade.phase };
    }, [EX_P, base0]);
    if (rs.disp !== base0.disp0) { await page.keyboard.press('KeyG'); await rafFrames(page, 3); }
    if (rs.id !== '1P' || rs.sec) throw new Error(`3: 連打の後に 1P の全体へ戻せない (${rs.id} 区間=${rs.sec} state=${rs.state} 暗転=${rs.fade})`);
    if (Date.now() - T0 > 170000) { res.notes.push(`⚠ 3: 時間の上限 (5 分) が近いので連打の後の 1P のお手本を省略 (経過 ${round((Date.now() - T0) / 1000, 0)}s)`); return; }
    const B = await demo();
    res.notes.push(`3: 連打の後の 1P お手本: res=${B.res} ${B.score} 点 [${B.faults.join(' / ')}]`);
    Object.assign(res.metrics, { r3DemoRes: B.res, r3DemoScore: B.score, r3DemoSimSec: round(B.simDur, 1) });
    if (!B.done || B.res !== 3) res.failures.push(`3: 連打の後の 1P のお手本が終わらない・結果が「お手本」でない (res=${B.res} ${B.failWhy})`);
    else if (B.score !== 100) res.failures.push(`3: 連打の後の 1P のお手本が 100 点でない: ${B.score} 点 [${B.faults.join(' / ')}] (XR の固定時計では 100 点。PCプレビューの固定時計でも同じはず)`);
  });

  if (Date.now() - T0 > 200000) { res.notes.push(`⚠ 4: 時間の上限 (5 分) が近いので入退場の繰り返しを省略 (経過 ${round((Date.now() - T0) / 1000, 0)}s)`); res.metrics.wallSec = round((Date.now() - T0) / 1000, 0); return finish(res); }
  // ---- 4. 入退場の繰り返し (試験場 → 区間 → もう一度 → 記録ボード → 再生 → 終了 → ボードを閉じる → MR へ) × 5 で資源が増えないか
  await withPage(ctx, res, openApp, async ({ page }) => {
    const hasSec = await page.evaluate(() => typeof window.__drone.exSecCycle === 'function');
    if (!hasSec) partSkip('4: 区間練習 (exSecCycle) が無い版: 区間の切替ともう一度の区間を省く');
    await startViaUi(page, 'mr');
    await waitReady(page, 0);
    await qaFixedClock(page, 50);
    let S1 = null, S5 = null, rpN = 0;
    for (let k = 1; k <= 5; k++) {
      if (!(await page.evaluate(() => window.__drone.vrRequestWorld(2)))) throw new Error(`4: ${k} 回目: vrRequestWorld(2) が拒否された`);
      await waitReady(page, 2).catch((e) => { throw new Error(`4: ${k} 回目: 試験場に入れない: ${firstLine(e)}`); });
      await page.evaluate((n) => { const d = window.__drone; if (d.sim.mode !== 1) d.exDemoStop(); d.exSetItem(n); }, EX_P);
      if (k === 1) { const r = await exDemoRun(page); await page.evaluate(() => window.__drone.exDemoStop()); res.notes.push(`4: 再生用の 1P お手本 res=${r.res} sim ${round(r.simDur, 1)}s`); }
      if (hasSec) {
        await page.evaluate(() => window.__drone.exSecCycle()); await waitFrames(page, 5);
        await page.evaluate(() => window.__drone.exRestartHold()); await waitFrames(page, 5);
        await page.evaluate((n) => { const d = window.__drone; if (d.sim.mode !== 1) d.exDemoStop(); d.exRestartHold(); d.exSetItem(n); }, EX_P);   // 区間練習から全体へ (着陸・停止)
      }
      await page.evaluate(() => window.__drone.rbOpen()); await waitFrames(page, 20);
      const ok = await page.evaluate(() => { const d = window.__drone; return d.rpCanEnter() ? d.rpStart(d.rpPickLatest() || d.rec.lastDemo) : false; });
      if (ok) {
        const on = await page.waitForFunction(() => window.__drone.rp.on && !window.__drone.rp.pending, null, { polling: 50, timeout: 30000 }).then(() => true, () => false);
        if (on) { rpN++; await waitFrames(page, 15); }
        await page.evaluate(() => { const d = window.__drone; if (d.rp.on) d.rpExit(); else if (d.rp.pending && d.rpCancel) d.rpCancel(); });
      } else res.notes.push(`4: ${k} 回目: 再生を始められない (rpCanEnter=${await page.evaluate(() => window.__drone.rpCanEnter())})`);
      await waitFrames(page, 3);
      await page.evaluate(() => { const d = window.__drone; if (!d.rb.open) d.rbOpen(); }); await waitFrames(page, 10);
      await page.evaluate(() => window.__drone.rbClose()); await waitFrames(page, 3);
      if (!(await page.evaluate(() => window.__drone.vrRequestWorld(0)))) throw new Error(`4: ${k} 回目: vrRequestWorld(0) が拒否された`);
      await waitReady(page, 0).catch((e) => { throw new Error(`4: ${k} 回目: MR に戻れない: ${firstLine(e)}`); });
      await waitFrames(page, 10);
      if (k === 1) S1 = await snapshot(page);
      if (k === 5) S5 = await snapshot(page);
      if (Date.now() - T0 > 210000 && k < 5) { res.notes.push(`⚠ 4: 時間の上限が近いので ${k} 回で打ち切り`); S5 = await snapshot(page); break; }
    }
    putSnap(res, 'r4c1', S1); putSnap(res, 'r4c5', S5);
    res.notes.push(`4: 1 回目の後 ${snapLine(S1)}`);
    res.notes.push(`4: 最後の後 ${snapLine(S5)} / 再生できた回数 ${rpN}`);
    const dg = S5.geo - S1.geo, dt = S5.tex - S1.tex, dh = S5.heapMB - S1.heapMB;
    Object.assign(res.metrics, { r4GeoDelta: dg, r4TexDelta: dt, r4HeapDeltaMB: round(dh, 2), r4Replays: rpN });
    if (dg > 5 || dt > 5) res.failures.push(`4: 入退場の繰り返しで three の資源が増える: geometries ${S1.geo} → ${S5.geo} (+${dg}) / textures ${S1.tex} → ${S5.tex} (+${dt})`);
    if (dh > 6) res.failures.push(`4: 入退場の繰り返しで GC 後の JS ヒープが ${S1.heapMB} → ${S5.heapMB} MB (+${dh.toFixed(2)} MB)`);
    if (!rpN) res.failures.push('4: 一度も再生できなかった (再生の資源を確かめられない)');
    const e = await page.evaluate(() => ({ n: window.__drone.rec.err, last: window.__drone.rec.errLast }));
    if (e.n) res.failures.push(`4: 記録の処理で例外 (rec.err ${e.n}): ${e.last}`);
  });
  res.metrics.wallSec = round((Date.now() - T0) / 1000, 0);
  return finish(res);
}

// ---------------------------------------------------------------- haptics: コントローラーの振動 (v1.8 候補)
// hapticCount (= 設定と片手ごとの 100 ms の間隔を通った回数。振動子が無くても数える) と、iwer のコントローラーの振動子 (GamepadHapticActuator.pulse) に
// 来た呼び出しで確かめる。お手本では鳴らない / 補助表示の試験で 残り時間 (2 回)・不合格 (2 回) が鳴り、その後は鳴り続けない / ?haptics=0 では鳴らない / 設定の保存
/** iwer のコントローラーの振動子 (hapticActuators[0].pulse) を包んで window.__qaPulse に [手, 強さ, ms] を記録する。XR 表示中に呼ぶ。包めなければ act=0 */
const hapPulseRec = (page) => page.evaluate(() => {
  const d = window.__drone, s = d.xrSession, out = { srcs: 0, act: 0, hands: [], err: '' };
  window.__qaPulse = window.__qaPulse || [];
  if (!s || !s.inputSources) return out;
  for (const src of s.inputSources) {
    out.srcs++;
    const g = src && src.gamepad, a = g && g.hapticActuators && g.hapticActuators[0];
    if (!a || typeof a.pulse !== 'function') continue;
    if (a.__qaRec) { out.act++; out.hands.push(src.handedness); continue; }
    const o = a.pulse, h = src.handedness;
    try { a.pulse = function (v, ms) { window.__qaPulse.push([h, Math.round(v * 100) / 100, ms]); return o.call(this, v, ms); }; } catch (e) { out.err = String(e).slice(0, 80); continue; }
    if (a.pulse === o) { out.err = '差し替えられない'; continue; }
    a.__qaRec = true; out.act++; out.hands.push(h);
  }
  return out;
});
const hapPulses = (page) => page.evaluate(() => (window.__qaPulse || []).slice());
const hapPulseClear = (page) => page.evaluate(() => { if (window.__qaPulse) window.__qaPulse.length = 0; });
const hapState = (page) => page.evaluate(() => { const d = window.__drone, el = document.getElementById('hapsel'); return { on: d.hapticsGet(), chk: el ? el.checked : null, ls: localStorage.getItem('mrdrone.haptics'), n: d.hapticCount }; });
async function hapReopen(page, ctx, query) {
  await page.goto(`${ctx.baseUrl}/index.html${query ? '?' + query : ''}`, { waitUntil: 'load' });
  await page.waitForFunction(() => !!document.querySelector('#modeGrid .mode') && !!window.__drone, null, { timeout: 30000 });
  return hapState(page);
}
/** 試験場 (XR) に入って 1P にする。固定時計 50 ms */
async function hapEnterExam(page) {
  await startViaUi(page, 'exam');
  await waitReady(page, 2).catch((e) => { throw new Error(`試験場に入れない: ${firstLine(e)}`); });
  await waitFrames(page, 10);
  await page.evaluate((n) => window.__drone.exSetItem(n), EX_P);
  const id = await page.evaluate(() => window.__drone.EX_ITEMS[window.__drone.ex.item].id);
  if (id !== '1P') throw new Error(`科目を 1P にできない (exSetItem(${EX_P}) 後 ${id})`);
  await qaFixedClock(page, 50);
}
/** 補助表示・手動で始動 (B と同じ exArmToggle) し、最初の指示 (離陸) から sim 0.5 秒待つ。着陸したまま (スロットルに触れない) */
async function hapArm(page) {
  const s = await page.evaluate(() => { const d = window.__drone, e = d.ex; e.disp = 1; d.exApplyDisp(); d.exArmToggle(); return { armed: e.armed, demo: e.demo, mode: d.sim.mode, state: d.sim.state, res: e.res }; });
  if (!s.armed || s.demo) throw new Error(`試験を始動できない (exArmToggle 後 armed=${s.armed} demo=${s.demo} mode=${s.mode} state=${s.state} res=${s.res})`);
  await page.waitForFunction(() => { const e = window.__drone.ex; return e.t > 0.5 && e.step && e.step.k !== 'idle'; }, null, { polling: 50, timeout: 30000 })
    .catch((e) => { throw new Error(`始動の後、最初の指示が出ない: ${firstLine(e)}`); });
}
/** 制限時間を今の経過 + sec にして「制限時間超過」で不合格にする (exStep の本物の判定)。結果が出るまで待つ */
async function hapForceTimeout(page, sec) {
  await page.evaluate((s) => { const e = window.__drone.ex; e.limit = e.t + s; }, sec);
  await page.waitForFunction(() => window.__drone.ex.res !== 0, null, { polling: 50, timeout: 20000 }).catch((e) => { throw new Error(`制限時間を縮めても結果が出ない: ${firstLine(e)}`); });
  return page.evaluate(() => { const e = window.__drone.ex; return { res: e.res, why: e.failWhy, faults: e.faults.length }; });
}
async function haptics(ctx) {
  const res = newResult(), T0 = Date.now();
  // ---- 1 / 2 / 4: 既定 (ON)。お手本 → 振動の関数 → 補助表示の試験で 残り時間・不合格
  await withPage(ctx, res, (c) => openWith(c, 'debug'), async ({ page }) => {
    const f = await page.evaluate(() => { const d = window.__drone; return { ok: !!(d && typeof d.hapticEv === 'function' && typeof d.haptic === 'function' && typeof d.hapticsSet === 'function' && typeof d.hapticsGet === 'function' && 'hapticCount' in d && document.getElementById('hapsel')), ver: (document.getElementById('ver') || {}).textContent || '' }; });
    if (!f.ok) { skipScenario(ctx, res, `振動 (__drone.hapticEv / haptic / hapticsSet / hapticsGet / hapticCount・#hapsel) が無い版 (${f.ver})`); return; }
    // (0) 既定: ON・チェックあり・保存なし。hapticsSet(save なし) はチェックを合わせるが保存しない
    const s0 = await hapState(page);
    const s0b = await page.evaluate(() => { const d = window.__drone, el = document.getElementById('hapsel'); const r = d.hapticsSet(false); const o = { r, on: d.hapticsGet(), chk: el.checked, ls: localStorage.getItem('mrdrone.haptics'), h: d.haptic(0.5, 80), n: d.hapticCount }; d.hapticsSet(true); o.back = d.hapticsGet(); return o; });
    res.notes.push(`(0) 既定: hapticsGet=${s0.on} #hapsel=${s0.chk} 保存=${s0.ls} / hapticsSet(false) → ${s0b.r}・#hapsel=${s0b.chk}・保存=${s0b.ls}・haptic()=${s0b.h}・回数 ${s0b.n} / 戻す → ${s0b.back}`);
    if (s0.on !== true || s0.chk !== true || s0.ls !== null) res.failures.push(`(0) 既定が ON・チェックあり・保存なし でない (hapticsGet=${s0.on} #hapsel=${s0.chk} 保存=${s0.ls})`);
    if (s0b.r !== false || s0b.on !== false || s0b.chk !== false || s0b.ls !== null || s0b.h !== false || s0b.n !== s0.n || s0b.back !== true) res.failures.push(`(0) hapticsSet(false) (保存なし): 戻り値 ${s0b.r} hapticsGet=${s0b.on} #hapsel=${s0b.chk} 保存=${s0b.ls} haptic()=${s0b.h} 回数 ${s0.n}→${s0b.n} 戻す ${s0b.back} (期待 false・false・false・null・false・変わらない・true)`);

    await hapEnterExam(page);
    const rec = await hapPulseRec(page);
    res.notes.push(`振動子: 入力 ${rec.srcs} 個のうち pulse を記録できたもの ${rec.act} (${rec.hands.join(',')})${rec.err ? ' / ' + rec.err : ''}`);
    if (!rec.act) res.notes.push('⚠ iwer のコントローラーに振動子 (hapticActuators[0].pulse) が無い・包めない: 振動子への呼び出しは確かめず、hapticCount だけで判定する');
    res.metrics.hapActuators = rec.act;

    // (1) 1P のお手本 (補助表示): 振動は 0 回 (お手本・自動飛行では鳴らさない)。結果は「お手本」で 100 点
    await page.evaluate(() => { const d = window.__drone; d.ex.disp = 1; d.exApplyDisp(); d.hapticCount = 0; });
    await hapPulseClear(page);
    const D = await exDemoRun(page);
    await sleep(400);   // 2 回目の振動 (setTimeout) が来るなら来るまで
    const d1 = await page.evaluate(() => ({ n: window.__drone.hapticCount, score: window.__drone.ex.score }));
    const p1 = await hapPulses(page);
    Object.assign(res.metrics, { hapDemoCount: d1.n, hapDemoPulses: p1.length, hapDemoRes: D.res, hapDemoScore: d1.score });
    res.notes.push(`(1) 1P お手本 (補助表示): res=${D.res} ${d1.score} 点 / 振動 ${d1.n} 回・振動子 ${p1.length} 回 [${D.faults.join(' / ')}]`);
    if (!D.done || D.res !== 3) res.failures.push(`(1) お手本が最後まで飛ばない、または結果が「お手本」でない (done=${D.done} res=${D.res} ${D.failWhy})`);
    else if (d1.score !== 100) res.failures.push(`(1) お手本が 100 点でない: ${d1.score} 点 [${D.faults.join(' / ')}]`);
    if (d1.n !== 0 || p1.length) res.failures.push(`(1) お手本で振動した: hapticCount=${d1.n} 振動子 ${p1.length} 回 ${JSON.stringify(p1.slice(0, 4))} (お手本では鳴らさない)`);
    if (D.w.nan) res.failures.push(`(1) お手本で位置が NaN (${D.w.nan} フレーム)`);
    await page.evaluate(() => window.__drone.exDemoStop());

    // (4) 振動の関数を直接: 両手に 1 回 / すぐ後は間隔 (100 ms) で通らない / 片手・範囲外の値は 0..1・1 ms 以上に丸める / 知らない出来事は鳴らない / 減点
    await sleep(200);
    await hapPulseClear(page);
    const A = await page.evaluate(async () => {
      const d = window.__drone, P = window.__qaPulse || [], w = (ms) => new Promise((r) => setTimeout(r, ms)), o = { c0: d.hapticCount };
      try {
        o.a = d.haptic(0.5, 80); o.b = d.haptic(0.5, 80); o.c1 = d.hapticCount; o.p1 = P.slice();
        await w(150); o.l = d.haptic(2, -5, 'left'); o.c2 = d.hapticCount; o.p2 = P.slice(o.p1.length);
        await w(150); o.u = d.hapticEv('nope'); o.c3 = d.hapticCount; o.dd = d.hapticEv('ded'); o.c4 = d.hapticCount; o.p3 = P.slice(o.p1.length + o.p2.length);
      } catch (e) { o.err = String(e && e.message || e); }
      return o;
    });
    const pf = (a) => (a || []).map((x) => x.join(':')).join(' ');
    res.notes.push(`(4) haptic(0.5,80)=${A.a} すぐもう一度=${A.b} 回数 ${A.c0}→${A.c1} 振動子 [${pf(A.p1)}] / haptic(2,-5,'left')=${A.l} → ${A.c2} [${pf(A.p2)}] / hapticEv('nope')=${A.u} → ${A.c3} / hapticEv('ded')=${A.dd} → ${A.c4} [${pf(A.p3)}]`);
    if (A.err) res.failures.push(`(4) 振動の関数が例外を投げた: ${A.err}`);
    else {
      if (A.a !== true || A.c1 !== A.c0 + 1) res.failures.push(`(4) haptic(0.5, 80) が通らない・数えない (戻り値 ${A.a} 回数 ${A.c0}→${A.c1})`);
      if (A.b !== false) res.failures.push(`(4) 100 ms 以内の 2 回目の haptic が通った (戻り値 ${A.b}。片手ごとに 0.1 秒に 1 回まで)`);
      if (A.l !== true || A.c2 !== A.c1 + 1) res.failures.push(`(4) 150 ms 後の haptic(2, -5, 'left') が通らない (戻り値 ${A.l} 回数 ${A.c1}→${A.c2})`);
      if (A.u !== false || A.c3 !== A.c2) res.failures.push(`(4) 知らない出来事 hapticEv('nope') で振動した (戻り値 ${A.u} 回数 ${A.c2}→${A.c3})`);
      if (A.dd !== true || A.c4 !== A.c3 + 1) res.failures.push(`(4) hapticEv('ded') が 1 回にならない (戻り値 ${A.dd} 回数 ${A.c3}→${A.c4})`);
      if (rec.act) {
        const both = (a, v, ms) => a.length === rec.act && a.every((x) => x[1] === v && x[2] === ms) && rec.hands.every((h) => a.some((x) => x[0] === h));
        if (!both(A.p1, 0.5, 80)) res.failures.push(`(4) haptic(0.5, 80) の振動子への呼び出しが 両手に 1 回ずつ (0.5, 80 ms) でない: [${pf(A.p1)}]`);
        if (A.p2.length !== 1 || A.p2[0].join(':') !== 'left:1:1') res.failures.push(`(4) haptic(2, -5, 'left') が 左手だけ・強さ 1・1 ms にならない: [${pf(A.p2)}]`);
        if (!both(A.p3, 0.5, 80)) res.failures.push(`(4) hapticEv('ded') の振動子への呼び出しが 両手に (0.5, 80 ms) でない: [${pf(A.p3)}]`);
      }
    }

    // (2) 補助表示の試験 (本物の判定): 制限時間の 8 割で「残りわずか」(軽く 2 回) → 制限時間超過で不合格 (強く 2 回 = 260 ms 後に 2 回目)。その後 2 秒は鳴らない
    await sleep(300);
    await hapArm(page);
    await hapPulseClear(page);
    const pc = await page.evaluate(() => {
      const d = window.__drone, e = d.ex, H = window.__qaHap = { c0: d.hapticCount, f0: e.faults.length, paceAt: null };
      e.limit = (e.t + 0.25) / d.EX_PACE_WARN;   // sim 0.25 秒後に「残りわずか」。不合格はその後 (ここで制限を大きくして止める)
      window.__qaAfterXrFrame = () => { if (H.paceAt === null && e.paceW) { H.paceAt = e.t; e.limit = 1e6; } };
      return { t: e.t, limit: e.limit, paceW: e.paceW };
    });
    const paceOk = await page.waitForFunction(() => window.__qaHap.paceAt !== null || window.__drone.ex.res !== 0, null, { polling: 50, timeout: 20000 }).then(() => true, () => false);
    await sleep(400);
    const pz = await page.evaluate(() => { const d = window.__drone, H = window.__qaHap; window.__qaAfterXrFrame = null; return { at: H.paceAt, dn: d.hapticCount - H.c0, df: d.ex.faults.length - H.f0, res: d.ex.res, paceW: d.ex.paceW }; });
    const pp = await hapPulses(page);
    res.metrics.hapPaceDelta = pz.dn;
    res.notes.push(`(2) 残りわずか: 経過 ${round(pc.t, 2)} s で制限を ${round(pc.limit, 2)} s に → ${pz.at === null ? '来ない' : '経過 ' + round(pz.at, 2) + ' s'} / 振動 +${pz.dn} (期待 2) 減点 +${pz.df} 振動子 [${pf(pp)}]`);
    if (!paceOk || pz.at === null) res.failures.push(`(2) 制限時間の 8 割を過ぎても「残りわずか」(ex.paceW) にならない (res=${pz.res})`);
    else if (!(pz.dn >= 1 && pz.dn <= 2 + pz.df)) res.failures.push(`(2) 残りわずか の振動が ${pz.dn} 回 (期待 2。減点 +${pz.df} の分は許容)`);
    else if (pz.dn !== 2) res.notes.push(`⚠ (2) 残りわずか の振動が ${pz.dn} 回 (期待 2)`);
    if (rec.act && pz.at !== null && !pp.some((x) => x[1] === 0.3 && x[2] === 40)) res.failures.push(`(2) 残りわずか の振動子への呼び出し (0.3, 40 ms) が無い: [${pf(pp)}]`);
    if (pz.res !== 0) res.failures.push(`(2) 残りわずか の確かめの間に結果が出た (res=${pz.res})`);

    await sleep(300);
    await hapPulseClear(page);
    const c1 = await page.evaluate(() => ({ n: window.__drone.hapticCount, f: window.__drone.ex.faults.length }));
    const F = await hapForceTimeout(page, 0.2);
    await sleep(450);   // 2 回目 (260 ms 後) まで
    const c2 = await page.evaluate(() => window.__drone.hapticCount);
    const fp = await hapPulses(page);
    await sleep(2000);
    const c3 = await page.evaluate(() => ({ n: window.__drone.hapticCount, res: window.__drone.ex.res, armed: window.__drone.ex.armed }));
    const fp3 = await hapPulses(page);
    const dF = F.faults - c1.f - 1;   // 減点の数 (不合格の行を除く)
    Object.assign(res.metrics, { hapFailDelta: c2 - c1.n, hapIdleDelta: c3.n - c2, hapFailPulses: fp.length });
    res.notes.push(`(2) 不合格: res=${F.res}「${F.why}」/ 振動 +${c2 - c1.n} (期待 2) 減点 +${dF} 振動子 [${pf(fp)}] / その後 2 秒で +${c3.n - c2} (振動子 +${fp3.length - fp.length})`);
    if (F.res !== 2 || !/制限時間/.test(F.why)) res.failures.push(`(2) 制限時間を過ぎても「制限時間超過」で不合格にならない (res=${F.res} ${F.why})`);
    if (!(c2 - c1.n >= 1 && c2 - c1.n <= 2 + Math.max(0, dF))) res.failures.push(`(2) 不合格の振動が ${c2 - c1.n} 回 (期待 2 = 強く 2 回。減点 +${dF} の分は許容)`);
    else if (c2 - c1.n !== 2) res.notes.push(`⚠ (2) 不合格の振動が ${c2 - c1.n} 回 (期待 2)`);
    if (c3.n !== c2 || fp3.length !== fp.length) res.failures.push(`(2) 不合格の後、何もしない 2 秒の間も振動が続いた (hapticCount +${c3.n - c2} 振動子 +${fp3.length - fp.length})`);
    if (rec.act && fp.filter((x) => x[1] === 0.9 && x[2] === 150).length < rec.act) res.failures.push(`(2) 不合格の振動子への呼び出し (0.9, 150 ms) が両手に届かない: [${pf(fp)}]`);
    if (rec.act && fp.some((x) => !(x[1] >= 0 && x[1] <= 1 && x[2] >= 1))) res.failures.push(`(2) 振動子へ範囲外の値: [${pf(fp)}]`);
    res.metrics.hapPulsesAll = fp3.length;
  });
  if (res.missing) return finish(res);

  // ---- 3: ?haptics=0 では同じ不合格でも 0 回 / 保存の '0' でチェックなし / チェックで '1' を保存 / ?haptics=0 は保存より優先 (保存は変えない)
  await withPage(ctx, res, (c) => openWith(c, 'debug&haptics=0'), async ({ page }) => {
    const a = await hapState(page);
    await page.evaluate(() => localStorage.setItem('mrdrone.haptics', '0'));
    const b = await hapReopen(page, ctx, 'debug');
    const t = await page.evaluate(() => { const el = document.getElementById('hapsel'); el.checked = true; el.dispatchEvent(new Event('change')); return { on: window.__drone.hapticsGet(), ls: localStorage.getItem('mrdrone.haptics'), chk: el.checked }; });
    const c = await hapReopen(page, ctx, 'debug&haptics=0');
    res.notes.push(`(3) ?haptics=0: hapticsGet=${a.on} #hapsel=${a.chk} 保存=${a.ls} / 保存 '0'・パラメータ無し: ${b.on} #hapsel=${b.chk} / チェックを入れる → ${t.on} 保存=${t.ls} / 再び ?haptics=0: ${c.on} #hapsel=${c.chk} 保存=${c.ls}`);
    if (a.on !== false || a.chk !== false || a.ls !== null) res.failures.push(`(3) ?haptics=0 で開いても OFF・チェックなし・保存なし でない (hapticsGet=${a.on} #hapsel=${a.chk} 保存=${a.ls})`);
    if (b.on !== false || b.chk !== false) res.failures.push(`(3) 保存が '0' でパラメータ無しなのに ON (hapticsGet=${b.on} #hapsel=${b.chk})`);
    if (t.on !== true || t.ls !== '1') res.failures.push(`(3) #hapsel にチェックを入れても ON・保存 '1' にならない (hapticsGet=${t.on} 保存=${t.ls})`);
    if (c.on !== false || c.chk !== false || c.ls !== '1') res.failures.push(`(3) ?haptics=0 が保存 ('1') より優先されない、または保存を書き換えた (hapticsGet=${c.on} #hapsel=${c.chk} 保存=${c.ls})`);
    await hapEnterExam(page);
    const rec = await hapPulseRec(page);
    await hapPulseClear(page);
    await page.evaluate(() => { window.__drone.hapticCount = 0; });
    await hapArm(page);
    const F = await hapForceTimeout(page, 0.3);   // 制限を短くするので「残りわずか」も同時に通る
    await sleep(600);
    const z = await page.evaluate(() => { const d = window.__drone; return { n: d.hapticCount, paceW: d.ex.paceW, h: d.haptic(0.5, 80), ev: d.hapticEv('fail'), n2: d.hapticCount }; });
    const zp = await hapPulses(page);
    res.metrics.hapOffCount = z.n2;
    res.notes.push(`(3) ?haptics=0 の試験: res=${F.res}「${F.why}」残りわずか=${z.paceW} / 振動 ${z.n} 回 / haptic()=${z.h} hapticEv('fail')=${z.ev} → ${z.n2} 回 / 振動子 ${zp.length} 回 (記録できた振動子 ${rec.act})`);
    if (F.res !== 2) res.failures.push(`(3) ?haptics=0: 制限時間を過ぎても不合格にならない (res=${F.res} ${F.why})`);
    if (z.n || z.n2 || z.h !== false || z.ev !== false || zp.length) res.failures.push(`(3) ?haptics=0 なのに振動した (不合格の後 ${z.n} 回 / haptic()=${z.h} hapticEv('fail')=${z.ev} → ${z.n2} 回 / 振動子 ${zp.length} 回)`);
  });
  res.metrics.wallSec = round((Date.now() - T0) / 1000, 0);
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
  netfail,
  overlay,
  xrvis,
  onepass,
  natfx,
  natenter,
  'wind3:exam': wind3exam,
  'wind3:nature': wind3nature,
  replay,
  gamepad,
  recio,
  pace,
  section,
  robust,
  haptics,
};
