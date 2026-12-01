// シナリオ定義。各シナリオは (ctx) => result を返す async 関数。
//   ctx = { browser, baseUrl, injectPath, shotDir, frames, newPage }
//   result = { ok, failures: [string], errors: {console, pageErrors, frameErr, blocked}, metrics: {...}, notes: [string], shots: {name: path} }
import fs from 'node:fs';
import path from 'node:path';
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFrames(page, n, timeout = 120000) {
  const f0 = await page.evaluate(() => window.__qaPerf.frames);
  await page.waitForFunction((t) => window.__qaPerf.frames >= t, f0 + n, { polling: 50, timeout });
}

async function openApp(ctx) {
  const q = await newQaPage(ctx.browser, ctx.injectPath);
  await q.page.goto(`${ctx.baseUrl}/index.html?debug`, { waitUntil: 'load' });
  await q.page.waitForFunction(() => !!window.__drone && !!document.querySelector('#modeGrid .mode'), null, { timeout: 30000 });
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
  return { console: q.log.errors.slice(0, 20), pageErrors: q.log.pageErrors.slice(0, 20), frameErr, blocked: q.log.blocked.slice(0, 20), warnings: q.log.warnings.slice(0, 10) };
}

function judge(res, e, { allowBlocked = false } = {}) {
  if (e.console.length) res.failures.push(`console.error ${e.console.length}件: ${e.console[0]}`);
  if (e.pageErrors.length) res.failures.push(`pageerror ${e.pageErrors.length}件: ${e.pageErrors[0].split('\n')[0]}`);
  if (e.frameErr && e.frameErr.n > 0) res.failures.push(`frameErr ${e.frameErr.n}回: ${e.frameErr.last}`);
  if (!allowBlocked && e.blocked.length) res.failures.push(`外部通信の試行 ${e.blocked.length}件: ${e.blocked[0]}`);
}

const newResult = () => ({ ok: true, failures: [], errors: null, metrics: {}, notes: [], shots: {} });
const finish = (res) => { res.ok = res.failures.length === 0; return res; };

// ---------------------------------------------------------------- boot
async function boot(ctx) {
  const res = newResult();
  const q = await openApp(ctx);
  try {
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
    res.errors = await collectErrors(q);
    judge(res, res.errors);
  } finally { await q.close(); }
  return finish(res);
}

// ---------------------------------------------------------------- 各ソロモード: 性能 + 写真素材 + スクリーンショット
function modeScenario(mode) {
  return async function run(ctx) {
    const res = newResult();
    const { world, label } = MODES[mode];
    const q = await openApp(ctx);
    try {
      const { page } = q;
      if (mode === 'nature') await page.evaluate(() => { try { window.__drone.natSetSeed(12345); } catch (e) { /* v1.3 以前 */ } });
      await startViaUi(page, mode);
      await waitReady(page, world).catch((e) => { res.failures.push(`ワールド ${world} に入れない: ${String(e.message).split('\n')[0]}`); });
      if (res.failures.length) { res.errors = await collectErrors(q); judge(res, res.errors); return finish(res); }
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
      await page.evaluate(() => { const p = window.__qaPerf; p.times.length = 0; p.sync.length = 0; p.intervals.length = 0; p.calls.length = 0; p.tris.length = 0; p.on = true; });
      const t0 = Date.now();
      await page.waitForFunction(([n, cap, t]) => window.__qaPerf.times.length >= n || performance.now() - t > cap, [ctx.frames, ctx.capMs, await page.evaluate(() => performance.now())], { polling: 100, timeout: ctx.capMs + 60000 });
      const wall = (Date.now() - t0) / 1000;
      const data = await page.evaluate(() => { const p = window.__qaPerf; p.on = false; return { times: p.times.slice(), sync: p.sync.slice(), intervals: p.intervals.slice(), calls: p.calls.slice(), tris: p.tris.slice() }; });
      const r = await page.evaluate(() => { const i = window.__drone.renderer.info; return { geometries: i.memory.geometries, textures: i.memory.textures, programs: i.programs ? i.programs.length : null, heap: performance.memory ? performance.memory.usedJSHeapSize : null, world: window.__drone.world.id }; });
      res.metrics = {
        ...res.metrics, frames: data.times.length, fps: round(data.times.length / wall, 1),
        frameMsMedian: round(median(data.times)), frameMsP95: round(pct(data.times, 95)), frameMsMean: round(mean(data.times)),
        syncMsMedian: round(median(data.sync)), syncMsP95: round(pct(data.sync, 95)), intervalMsMedian: round(median(data.intervals)),
        drawCalls: median(data.calls), triangles: median(data.tris), geometries: r.geometries, textures: r.textures, programs: r.programs,
        heapMB: r.heap == null ? null : round(r.heap / 1048576, 1), heapGrowthMB: r.heap == null || mem0 == null ? null : round((r.heap - mem0) / 1048576, 1),
      };
      if (data.times.length < ctx.minFrames) res.failures.push(`計測できたフレームが少ない: ${data.times.length} (最低 ${ctx.minFrames})`);
      if (data.times.length < ctx.frames) res.notes.push(`計測は ${wall.toFixed(0)}s で打ち切り: ${data.times.length}/${ctx.frames} フレーム`);
      if (!(res.metrics.drawCalls > 0)) res.failures.push('描画呼び出しが 0 (何も描かれていない)');

      // スクリーンショット: 状態を固定 (シミュレーション停止) して2枚。1枚目と2枚目の差 = そのバージョン自身のノイズ
      const st = await page.evaluate(() => { const d = window.__drone; d.dbg.freeze = true; return { y: +d.pos.y.toFixed(2), state: d.sim.state, mode: d.sim.mode, hasCtl: d.input.hasController, cam: d.world.cam }; });
      res.notes.push(`撮影時の状態: ${JSON.stringify(st)}`);
      await waitFrames(page, 6);
      const shot = async (suffix) => { const f = path.join(ctx.shotDir, `${mode}${suffix}.png`); fs.mkdirSync(ctx.shotDir, { recursive: true }); await page.screenshot({ path: f, animations: 'disabled' }); return f; };
      res.shots[mode] = await shot('');
      await waitFrames(page, 10);
      res.shots[mode + '#noise'] = await shot('_b');

      res.errors = await collectErrors(q);
      judge(res, res.errors);
    } finally { await q.close(); }
    return finish(res);
  };
}

// ---------------------------------------------------------------- コントローラー入力
async function input(ctx) {
  const res = newResult();
  const q = await openApp(ctx);
  try {
    const { page } = q;
    await startViaUi(page, 'mr');
    await waitReady(page, 0);
    await waitFrames(page, 20);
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
    const manual = s3.mode !== s2.mode;
    if (manual) {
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
    res.errors = await collectErrors(q);
    judge(res, res.errors);
  } finally { await q.close(); }
  return finish(res);
}

// ---------------------------------------------------------------- みんなで: 実通信はしない。ソロが通信コードを動かさないことの確認
async function multi(ctx) {
  const res = newResult();
  const q = await openApp(ctx);
  try {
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
    res.metrics = { netOn: net.on, room: net.room || '', scripts: net.scripts.length, websockets: net.sock.ws, rtc: net.sock.rtc, blockedRequests: q.log.blocked.length };
    if (net.on) res.failures.push('ソロ開始なのに net.on=true');
    if (net.room) res.failures.push(`ソロ開始なのにルーム名が入っている: ${net.room}`);
    if (net.sock.ws || net.sock.rtc) res.failures.push(`ソロ開始で WebSocket/RTC を生成 (ws=${net.sock.ws} rtc=${net.sock.rtc})`);
    if (net.scripts.some((s) => /peerjs/i.test(s))) res.failures.push('ソロ開始で PeerJS を読み込んだ');
    res.errors = await collectErrors(q);
    judge(res, res.errors);
  } finally { await q.close(); }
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
};
