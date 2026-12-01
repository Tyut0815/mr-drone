// シナリオ定義。各シナリオは (ctx) => result を返す async 関数。
//   ctx = { browser, baseUrl, injectPath, shotDir, frames, minFrames, capMs, track, key }
//   result = { ok, failures: [string], errors: {console, pageErrors, frameErr, blocked, counts}, metrics: {...}, notes: [string], shots: {name: path}, data?: {...} }
import fs from 'node:fs';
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
};
