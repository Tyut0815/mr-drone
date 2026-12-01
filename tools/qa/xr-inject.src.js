// iwer を使って Quest 3 のエミュレーションを navigator.xr に注入する (esbuild で IIFE にまとめて addInitScript する)
import { XRDevice, metaQuest3 } from 'iwer';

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
const px = new Uint8Array(4);
let lastT0 = 0;
const patch = (proto) => {
  if (!proto || proto.__qaPatched) return;
  const orig = proto.requestAnimationFrame;
  proto.requestAnimationFrame = function (cb) {
    return orig.call(this, (t, f) => {
      const t0 = performance.now();
      if (perf.on && lastT0) perf.intervals.push(t0 - lastT0);
      lastT0 = t0;
      try { return cb(t, f); }
      finally {
        const d = performance.now() - t0; perf.frames++;
        if (perf.on) {
          perf.times.push(d);
          // GL の完了まで待った時間 (= SwiftShader の描画処理を含む。GPU負荷の代理指標)
          try { const gl = window.__drone && window.__drone.renderer.getContext(); if (gl) { gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); perf.sync.push(performance.now() - t0); } } catch (e) { /* ignore */ }
          const r = window.__drone && window.__drone.renderer && window.__drone.renderer.info.render;   // 直近のメイン描画 (autoReset)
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
  window.__qaSessionMode = mode;
  window.__qaSessionInit = init ? JSON.parse(JSON.stringify(init)) : null;
  return s;
};
