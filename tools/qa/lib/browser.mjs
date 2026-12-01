// Playwright の起動と、1シナリオ分の「まっさらなページ」の用意 (外部通信遮断・three のローカル配信・XRエミュレーション注入)
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const QA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT_DIR = path.join(QA_DIR, 'out');
const THREE_DIR = path.join(QA_DIR, 'node_modules', 'three');
const CHROME_DEFAULT = '/tmp/claude-0/chs/chrome-headless-shell/linux-131.0.6778.204/chrome-headless-shell-linux64/chrome-headless-shell';

export const VIEWPORT = { width: 480, height: 270 };   // 小さいほど SwiftShader の描画が速い (1280x720 だと自然VRは約1fps)
const LOCAL = /^(https?|wss?):\/\/(127\.0\.0\.1|localhost)[:/]/;

export async function launch() {
  const executablePath = process.env.QA_CHROME || CHROME_DEFAULT;
  if (!fs.existsSync(executablePath)) throw new Error(`Chrome が見つかりません: ${executablePath} (環境変数 QA_CHROME で指定)`);
  return chromium.launch({
    executablePath,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--enable-precise-memory-info', '--ignore-gpu-blocklist'],
  });
}

/**
 * 新しいコンテキストとページを作る。
 * 戻り値 { page, ctx, log, close }。log = { errors, warnings, pageErrors, blocked, counts } (全部 JSON 化できる)。
 * track (Set) を渡すと、作ったコンテキストを登録する (シナリオがタイムアウトした時に呼び出し側が確実に閉じるため)。
 */
export async function newQaPage(browser, injectPath, track) {
  // serviceWorkers: 'block' … Service Worker 経由の取得は route を通らないので、そもそも登録させない
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1, serviceWorkers: 'block' });
  if (track) { track.add(ctx); ctx.once('close', () => track.delete(ctx)); }
  await ctx.addInitScript({ path: injectPath });
  // 通信を試みたかを検出する (ソロでは 0 のはず): WebSocket / RTCPeerConnection の生成回数
  await ctx.addInitScript(() => {
    window.__qaNet = { ws: 0, rtc: 0 };
    const WS = window.WebSocket; if (WS) window.WebSocket = new Proxy(WS, { construct(t, a) { window.__qaNet.ws++; return Reflect.construct(t, a); } });
    const RTC = window.RTCPeerConnection; if (RTC) window.RTCPeerConnection = new Proxy(RTC, { construct(t, a) { window.__qaNet.rtc++; return Reflect.construct(t, a); } });
  });
  const log = { errors: [], warnings: [], pageErrors: [], blocked: [], counts: { errors: 0, pageErrors: 0, blocked: 0 } };
  const blocked = (u) => { log.counts.blocked++; if (log.blocked.length < 50) log.blocked.push(u.slice(0, 160)); };
  // 外部へは出さない (コンテキスト単位: ポップアップ・iframe・ワーカーの取得も含む)。three だけは cdn.jsdelivr.net の URL を
  // ローカルの node_modules/three から返す (後から登録した route が優先される)
  await ctx.route((u) => !LOCAL.test(u.href) && /^https?:/.test(u.protocol), (rt) => { blocked(rt.request().url()); rt.abort(); });
  await ctx.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/three@0\.170\.0\//, (rt) => {
    const u = new URL(rt.request().url());
    const rel = u.pathname.replace('/npm/three@0.170.0/', '');
    const file = path.join(THREE_DIR, rel);
    if (!file.startsWith(THREE_DIR + path.sep) || !fs.existsSync(file)) { blocked(rt.request().url()); return rt.abort(); }
    return rt.fulfill({ path: file, contentType: 'text/javascript' });
  });
  // WebSocket (PeerJS のシグナリング等) は route では止まらない: routeWebSocket で外部宛てをすぐ閉じる
  if (typeof ctx.routeWebSocket === 'function') {
    await ctx.routeWebSocket((u) => !LOCAL.test(u.href), (ws) => { blocked(ws.url()); ws.close({ code: 1008, reason: 'qa: external blocked' }); });
  }
  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.type();
    if (t !== 'error' && t !== 'warning') return;
    const text = m.text().slice(0, 300);
    const url = m.location() && m.location().url || '';
    if (/Failed to load resource/.test(text) && /^https?:\/\//.test(url) && !LOCAL.test(url)) return;   // 遮断した外部リクエストの副産物 (blocked に記録済み)
    if (/GPU stall due to ReadPixels/.test(text)) return;   // 計測用の readPixels (xr-inject) が出す Chrome の性能警告
    if (t === 'error') { log.counts.errors++; if (log.errors.length < 50) log.errors.push(text); } else if (log.warnings.length < 50) log.warnings.push(text);
  });
  page.on('pageerror', (e) => { log.counts.pageErrors++; if (log.pageErrors.length < 50) log.pageErrors.push(String(e && e.stack || e).slice(0, 500)); });
  page.on('crash', () => { log.counts.pageErrors++; log.pageErrors.push('ページがクラッシュした (renderer crash)'); });
  return { page, ctx, log, close: () => ctx.close().catch(() => {}) };
}
