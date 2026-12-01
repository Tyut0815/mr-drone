// Playwright の起動と、1シナリオ分の「まっさらなページ」の用意 (外部通信遮断・three のローカル配信・XRエミュレーション注入)
import { chromium } from 'playwright';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const QA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const OUT_DIR = path.join(QA_DIR, 'out');
const THREE_DIR = path.join(QA_DIR, 'node_modules', 'three');
const CHROME_DEFAULT = '/tmp/claude-0/chs/chrome-headless-shell/linux-131.0.6778.204/chrome-headless-shell-linux64/chrome-headless-shell';

export const VIEWPORT = { width: 480, height: 270 }   // 小さいほど SwiftShader の描画が速い (1280x720 だと自然VRは約1fps);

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
 * 戻り値 { page, log, close }。log = { errors, warnings, pageErrors, blocked, wsOpened } (全部 JSON 化できる)。
 */
export async function newQaPage(browser, injectPath) {
  const ctx = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: 1 });
  await ctx.addInitScript({ path: injectPath });
  // 通信を試みたかを検出する (ソロでは 0 のはず): WebSocket / RTCPeerConnection の生成回数
  await ctx.addInitScript(() => {
    window.__qaNet = { ws: 0, rtc: 0 };
    const WS = window.WebSocket; if (WS) window.WebSocket = new Proxy(WS, { construct(t, a) { window.__qaNet.ws++; return Reflect.construct(t, a); } });
    const RTC = window.RTCPeerConnection; if (RTC) window.RTCPeerConnection = new Proxy(RTC, { construct(t, a) { window.__qaNet.rtc++; return Reflect.construct(t, a); } });
  });
  const page = await ctx.newPage();
  const log = { errors: [], warnings: [], pageErrors: [], blocked: [] };
  // 外部へは出さない。three だけは cdn.jsdelivr.net の URL をローカルの node_modules/three から返す (後から登録した route が優先される)
  await page.route(/^https?:\/\/(?!(127\.0\.0\.1|localhost)[:/])/, (rt) => { log.blocked.push(rt.request().url().slice(0, 160)); rt.abort(); });
  await page.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/three@0\.170\.0\//, (rt) => {
    const u = new URL(rt.request().url());
    const rel = u.pathname.replace('/npm/three@0.170.0/', '');
    const file = path.join(THREE_DIR, rel);
    if (!file.startsWith(THREE_DIR) || !fs.existsSync(file)) { log.blocked.push(rt.request().url().slice(0, 160)); return rt.abort(); }
    return rt.fulfill({ path: file, contentType: 'text/javascript' });
  });
  page.on('console', (m) => {
    const t = m.type();
    if (t !== 'error' && t !== 'warning') return;
    const text = m.text().slice(0, 300);
    const url = m.location() && m.location().url || '';
    if (/^https?:\/\//.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url) && /Failed to load resource/.test(text)) return;   // 遮断した外部リクエストの副産物 (blocked に記録済み)
    if (/GPU stall due to ReadPixels/.test(text)) return;   // 計測用の readPixels (xr-inject) が出す Chrome の性能警告
    (t === 'error' ? log.errors : log.warnings).push(text);
  });
  page.on('pageerror', (e) => log.pageErrors.push(String(e && e.stack || e).slice(0, 500)));
  return { page, log, close: () => ctx.close() };
}
