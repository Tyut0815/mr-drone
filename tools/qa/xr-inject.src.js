// iwer を使って Quest 3 のエミュレーションを navigator.xr に注入する (esbuild で IIFE にまとめて addInitScript する)
import { XRDevice, metaQuest3 } from 'iwer';

// --- 乱数の固定: Math.random をシード付きの決定的な乱数 (mulberry32) に置き換える ---
// 自動飛行の行き先・プロペラの初期角などが毎回同じになり、版どうし・同じ版の2回の結果を比べられる。
// (アプリの本番の挙動ではないが、乱数の「値」が違うだけで、使われ方は変わらない)
{
  let s = 0x2f6b1c65 >>> 0;
  Math.random = function () { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  window.__qaSeedRandom = (seed) => { s = seed >>> 0; };
}

// --- タイマーの計数 (soak 用): 生きている setInterval の数と、まだ発火していない setTimeout の数 ---
// 元の挙動は変えない (引数・戻り値はそのまま)。setTimeout は発火時・clearTimeout 時に Set から外す。
{
  const ivs = new Set(), tos = new Set();
  const sI = window.setInterval, cI = window.clearInterval, sT = window.setTimeout, cT = window.clearTimeout;
  window.setInterval = function (fn, ms, ...a) { const id = sI.call(this, fn, ms, ...a); ivs.add(id); return id; };
  window.clearInterval = function (id) { ivs.delete(id); return cI.call(this, id); };
  window.setTimeout = function (fn, ms, ...a) {
    if (typeof fn !== 'function') return sT.call(this, fn, ms, ...a);   // 文字列コード (使われない) はそのまま
    const id = sT.call(this, function (...b) { tos.delete(id); return fn.apply(this, b); }, ms, ...a);
    tos.add(id); return id;
  };
  window.clearTimeout = function (id) { tos.delete(id); return cT.call(this, id); };
  window.__qaTimers = { intervals: () => ivs.size, timeouts: () => tos.size };
}

// 深度センシングは外す: three r170 は depth-sensing 有効時に XRWebGLBinding.createProjectionLayer (レイヤー機能) を前提にするが、
// iwer のレイヤー実装は XRWebGLLayer 経路のみで動くため。深度オクルージョンは本ハーネスでは検証できない (README に記載)。
const cfg = { ...metaQuest3, supportedFeatures: metaQuest3.supportedFeatures.filter((f) => f !== 'depth-sensing' && f !== 'layers') };
const dev = new XRDevice(cfg);
dev.installRuntime({ forceInstall: true });
dev.position.set(0, 1.6, 0);
window.__xrdev = dev;

// --- XRフレームのJS時間計測: セッションの requestAnimationFrame コールバックを包む ---
const perf = { times: [], sync: [], intervals: [], calls: [], tris: [], frames: 0, on: false };
window.__qaPerf = perf;
// --- 「XRフレームの外で動いていないか」の計測 (二重ループの検出) ---
//   renderIn / renderOut: XR表示中の renderer.render 呼び出しのうち、XRフレームのコールバックの中 / 外で来たもの
//   simOut: 前のXRフレームの終わりから次のXRフレームの始まりまでの間に sim.t (シミュレーション時刻) が進んだ回数
//   xrFrames: XRフレームの数 (コールバックを呼んだ XRFrame の個数)
const loop = { inXr: false, xrFrames: 0, renderIn: 0, renderOut: 0, simOut: 0, simOutDt: 0, lastSimT: null, patched: false };
window.__qaLoop = loop;
window.__qaLoopReset = () => { loop.renderIn = loop.renderOut = loop.simOut = loop.simOutDt = 0; loop.xrFrames = 0; loop.lastSimT = null; };
// --- 決定的な時計: on のとき、XRフレームのコールバックに渡す時刻を「t0 + n × step」に置き換える (実時間に依らない dt) ---
const clock = { on: false, t: 100000, step: 1000 / 72, n: 0 };
window.__qaClock = clock;
// --- フレームごとのフック (入力スクリプト・記録): window.__qaOnXrFrame(n) は XRフレームの最初、__qaAfterXrFrame(n) は最後に呼ぶ ---

function patchRenderer() {
  const d = window.__drone;
  if (loop.patched || !d || !d.renderer) return;
  const r = d.renderer, orig = r.render;
  r.render = function (s, c) {
    if (r.xr && r.xr.isPresenting) { if (loop.inXr) loop.renderIn++; else loop.renderOut++; }
    return orig.call(this, s, c);
  };
  loop.patched = true;
}
window.__qaPatchRenderer = patchRenderer;

const px = new Uint8Array(4);
let lastT0 = 0, lastFrame = null, frameIdx = -1;
const patch = (proto) => {
  if (!proto || proto.__qaPatched) return;
  const orig = proto.requestAnimationFrame;
  proto.requestAnimationFrame = function (cb) {
    return orig.call(this, (t, f) => {
      const newFrame = f !== lastFrame;
      if (newFrame) { lastFrame = f; frameIdx++; loop.xrFrames++; if (clock.on) { clock.t += clock.step; clock.n++; } }
      const d = window.__drone;
      patchRenderer();
      if (newFrame && d && d.sim && loop.lastSimT != null && d.sim.t !== loop.lastSimT) { loop.simOut++; loop.simOutDt += d.sim.t - loop.lastSimT; }
      if (newFrame && typeof window.__qaOnXrFrame === 'function') { try { window.__qaOnXrFrame(frameIdx); } catch (e) { /* ignore */ } }
      const t0 = performance.now();
      if (perf.on && lastT0) perf.intervals.push(t0 - lastT0);
      lastT0 = t0;
      loop.inXr = true;
      try { return cb(clock.on ? clock.t : t, f); }
      finally {
        loop.inXr = false;
        if (d && d.sim) loop.lastSimT = d.sim.t;
        if (typeof window.__qaAfterXrFrame === 'function') { try { window.__qaAfterXrFrame(frameIdx); } catch (e) { /* ignore */ } }
        const dd = performance.now() - t0; perf.frames++;
        if (perf.on) {
          perf.times.push(dd);
          // GL の完了まで待った時間 (= SwiftShader の描画処理を含む。GPU負荷の代理指標)
          try { const gl = d && d.renderer.getContext(); if (gl) { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); perf.sync.push(performance.now() - t0); } } catch (e) { /* ignore */ }
          const r = d && d.renderer && d.renderer.info.render;   // 直近のメイン描画 (autoReset)
          if (r) { perf.calls.push(r.calls); perf.tris.push(r.triangles); }
        }
      }
    });
  };
  proto.__qaPatched = true;
};
// XRSessionインスタンスはセッション作成時に生成される: requestSession を包んで確実に patch する
const xr = navigator.xr;
const origReq = xr.requestSession.bind(xr);
xr.requestSession = async (mode, init) => {
  const s = await origReq(mode, init);
  patch(Object.getPrototypeOf(s));
  loop.lastSimT = null; lastFrame = null; frameIdx = -1; clock.n = 0;
  window.__qaSession = s;
  window.__qaSessionMode = mode;
  window.__qaSessionInit = init ? JSON.parse(JSON.stringify(init)) : null;
  s.addEventListener('end', () => { loop.lastSimT = null; });
  return s;
};
