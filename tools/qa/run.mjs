#!/usr/bin/env node
// mr-drone 自動QAハーネス: node tools/qa/run.mjs [--ref <git-ref>] [--only <name>] [--frames N]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { serveDir } from './lib/server.mjs';
import { launch, OUT_DIR } from './lib/browser.mjs';
import { SCENARIOS, trajDev, PHYS_N } from './lib/scenarios.mjs';

const QA_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(QA_DIR, '..', '..');

// ---------- 引数 ----------
const args = process.argv.slice(2);
const opt = { ref: null, only: null, frames: 300, capSec: 40 };
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--ref') opt.ref = args[++i];
  else if (a === '--only') opt.only = args[++i];
  else if (a === '--frames') opt.frames = Math.max(30, parseInt(args[++i], 10) || 300);
  else if (a === '--cap') opt.capSec = Math.max(5, parseInt(args[++i], 10) || 40);
  else if (a === '-h' || a === '--help') { console.log('usage: node tools/qa/run.mjs [--ref <git-ref>] [--only <scenario>] [--frames N] [--cap SEC]\nscenarios: ' + Object.keys(SCENARIOS).join(', ')); process.exit(0); }
  else { console.error('unknown arg: ' + a); process.exit(2); }
}
const names = Object.keys(SCENARIOS).filter((n) => !opt.only || n === opt.only || n.startsWith(opt.only + ':'));
if (!names.length) { console.error(`シナリオがない: ${opt.only} (候補: ${Object.keys(SCENARIOS).join(', ')})`); process.exit(2); }

const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8' }).trim();

// ---------- ビルド対象 ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const injectPath = path.join(OUT_DIR, 'xr-inject.js');
await esbuild.build({ entryPoints: [path.join(QA_DIR, 'xr-inject.src.js')], bundle: true, format: 'iife', outfile: injectPath, logLevel: 'warning' });

const targets = [];
{
  let dirty = false; try { dirty = git('status', '--porcelain', '--', 'index.html', 'assets', 'manifest.webmanifest') !== ''; } catch { /* ignore */ }
  let sha = ''; try { sha = git('rev-parse', '--short', 'HEAD'); } catch { sha = 'worktree'; }
  targets.push({ key: 'cur', label: `作業ツリー (${sha}${dirty ? '+dirty' : ''})`, root: REPO });
}
if (opt.ref) {
  let sha; try { sha = git('rev-parse', '--short', opt.ref); } catch { console.error(`git ref を解決できない: ${opt.ref}`); process.exit(2); }
  const dir = path.join(OUT_DIR, `ref-${sha}`);
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const tar = execFileSync('git', ['archive', sha], { cwd: REPO, maxBuffer: 1 << 30 });
  execFileSync('tar', ['-x', '-C', dir], { input: tar });
  targets.push({ key: 'ref', label: `ref ${opt.ref} (${sha})`, root: dir });
}

// ---------- 実行 ----------
// 後始末: 例外・Ctrl+C でも Chrome とサーバーを残さない
let browser = null;
const cleanup = async () => {
  for (const t of targets) if (t.server) { try { await t.server.close(); } catch { /* ignore */ } t.server = null; }
  if (browser) { try { await browser.close(); } catch { /* ignore */ } browser = null; }
};
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { console.error(`\n${sig}: 中断します`); cleanup().finally(() => process.exit(130)); });

const results = { cur: {}, ref: {} };
const t00 = Date.now();
const SCEN_TIMEOUT = 300000;
try {
  browser = await launch();
  for (const t of targets) t.server = await serveDir(t.root);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    // 同じシナリオを cur と ref で連続して走らせる (負荷の揺らぎを揃える)。順番はシナリオごとに入れ替える
    // (常に cur → ref だと、2番目の方がディスクキャッシュ・JIT の温まり・CPU の熱の影響を系統的に受ける)
    const order = i % 2 === 0 ? targets : [...targets].reverse();
    for (const t of order) {
      const t0 = Date.now();
      const shotDir = path.join(OUT_DIR, 'shots', t.key);
      process.stdout.write(`[${t.key}] ${name} ... `);
      const track = new Set();
      let r, timer;
      try {
        r = await Promise.race([
          SCENARIOS[name]({ browser, baseUrl: t.server.url, injectPath, shotDir, frames: opt.frames, minFrames: Math.min(80, opt.frames), capMs: opt.capSec * 1000, track, key: t.key }),
          new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`シナリオがタイムアウト (${SCEN_TIMEOUT / 60000}分)`)), SCEN_TIMEOUT); }),
        ]);
      } catch (e) {
        r = { ok: false, failures: [`例外: ${String(e && e.message || e).split('\n')[0]}`], errors: null, metrics: {}, notes: [], shots: {} };
      } finally {
        clearTimeout(timer);
        // タイムアウトしたシナリオのページは裏で動き続けるので、ここで確実に閉じる (次のシナリオの計測を乱さない)
        for (const c of track) await c.close().catch(() => {});
      }
      r.seconds = Math.round((Date.now() - t0) / 100) / 10;
      r.order = order.indexOf(t);
      results[t.key][name] = r;
      console.log(`${r.skipped && r.ok ? 'SKIP' : r.ok ? 'OK' : 'FAIL'} (${r.seconds}s)${r.ok ? (r.skipped ? ' - ' + r.notes.filter((n) => n.startsWith('スキップ')).join(' / ') : '') : ' - ' + r.failures.join(' / ')}`);
    }
  }
} finally {
  await cleanup();
}

// ---------- スクリーンショット比較 ----------
const readPng = (f) => PNG.sync.read(fs.readFileSync(f));
function diffPng(fa, fb, outFile) {
  const A = readPng(fa), B = readPng(fb);
  if (A.width !== B.width || A.height !== B.height) return { pct: null, note: `サイズ違い ${A.width}x${A.height} / ${B.width}x${B.height}` };
  const out = new PNG({ width: A.width, height: A.height });
  const n = pixelmatch(A.data, B.data, out.data, A.width, A.height, { threshold: 0.1 });
  if (outFile) { fs.mkdirSync(path.dirname(outFile), { recursive: true }); fs.writeFileSync(outFile, PNG.sync.write(out)); }
  return { pct: Math.round(n / (A.width * A.height) * 10000) / 100 };
}
const shotDiffs = {};
for (const mode of ['mr', 'nature', 'exam', 'mrexam']) {
  const c = results.cur[`mode:${mode}`], rf = results.ref[`mode:${mode}`];
  const row = {};
  if (c && c.shots[mode] && c.shots[mode + '#noise']) row.noiseCur = diffPng(c.shots[mode], c.shots[mode + '#noise'], null).pct;
  if (rf && rf.shots[mode] && rf.shots[mode + '#noise']) row.noiseRef = diffPng(rf.shots[mode], rf.shots[mode + '#noise'], null).pct;
  if (c && rf && c.shots[mode] && rf.shots[mode]) {
    const d = diffPng(c.shots[mode], rf.shots[mode], path.join(OUT_DIR, 'diff', `${mode}.png`));
    row.diffPct = d.pct; row.note = d.note; row.diffPng = path.relative(OUT_DIR, path.join(OUT_DIR, 'diff', `${mode}.png`));
  }
  if (Object.keys(row).length) shotDiffs[mode] = row;
}

// ---------- 比較 ----------
const PERF = [   // [key, ラベル, 悪化とみなす最小の絶対差 (小さな値の揺らぎで ⚠ が出ないように)]。全て小さいほど良い
  ['syncMsMedian', 'フレーム(GL同期込み) 中央値(ms)', 1], ['syncMsP95', 'フレーム(GL同期込み) p95(ms)', 2], ['frameMsMedian', 'フレームJS 中央値(ms)', 0.5], ['frameMsP95', 'フレームJS p95(ms)', 1.5],
  ['drawCalls', '描画呼び出し', 2], ['triangles', '三角形', 500], ['geometries', 'geometries', 1], ['textures', 'textures', 1], ['heapMB', 'JSヒープ(MB)', 5],
];
const THRESH = 0.10;
const delta = (cur, ref) => (cur == null || ref == null || ref === 0 ? null : (cur - ref) / ref);
const fmt = (v) => (v == null ? '-' : typeof v === 'number' ? String(Math.round(v * 100) / 100) : String(v));
const fmtPct = (d) => (d == null ? '-' : `${d >= 0 ? '+' : ''}${(d * 100).toFixed(1)}%`);
const perfRows = [];
for (const name of names.filter((n) => n.startsWith('mode:'))) {
  const c = results.cur[name], rf = results.ref[name];
  for (const [k, label, minAbs] of PERF) {
    const cv = c && c.metrics[k], rv = rf && rf.metrics[k];
    if (cv == null && rv == null) continue;
    const d = rf ? delta(cv, rv) : null;
    perfRows.push({ scenario: name, metric: k, label, cur: cv, ref: rv, delta: d, worse: d != null && d > THRESH && cv - rv >= minAbs });
  }
}

const cur = results.cur;
const failed = Object.entries(cur).filter(([, r]) => !r.ok);
const refFailed = Object.entries(results.ref).filter(([, r]) => !r.ok);
const worse = perfRows.filter((r) => r.worse);

let md = `# mr-drone QA レポート\n\n- 実行: ${new Date().toISOString()}  (所要 ${Math.round((Date.now() - t00) / 1000)}s, 計測 最大${opt.frames}フレームまたは${opt.capSec}s/シナリオ)\n- 現在: ${targets[0].label}\n${opt.ref ? `- 比較元: ${targets[1].label}\n` : ''}- 注意: 時間は SwiftShader (CPU描画) 上の値。「JS」= XRフレームコールバックの所要、「GL同期込み」= その直後に readPixels で描画完了まで待った時間 (SwiftShader の描画負荷の代理指標)。Quest 実機の値ではなく、版どうしの相対比較としてのみ意味がある。\n\n`;
md += `## 結果\n\n| シナリオ | 現在 | ${opt.ref ? 'ref | ' : ''}失敗内容 |\n|---|---|${opt.ref ? '---|' : ''}---|\n`;
for (const n of names) {
  const c = cur[n], rf = results.ref[n];
  md += `| ${n} | ${c.skipped && c.ok ? 'SKIP' : c.ok ? 'PASS' : '**FAIL**'} (${c.seconds}s) | ${opt.ref ? (rf.skipped && rf.ok ? 'SKIP' : rf.ok ? 'PASS' : 'FAIL') + ' | ' : ''}${c.failures.join('<br>') || ''}${opt.ref && !rf.ok ? (c.failures.length ? '<br>' : '') + 'ref: ' + rf.failures.join('<br>ref: ') : ''} |\n`;
}
md += `\nSKIP = その版に機能が無いので判定しない (新機能のシナリオを旧版の --ref で走らせた時など)。理由は各シナリオのメモ。\n`;
md += `\n## 性能・描画量${opt.ref ? ' (現在 vs ref)' : ''}\n\n`;
if (opt.ref) {
  md += `| シナリオ | 指標 | 現在 | ref | 差 |\n|---|---|---|---|---|\n`;
  for (const r of perfRows) md += `| ${r.scenario} | ${r.label} | ${fmt(r.cur)} | ${fmt(r.ref)} | ${fmtPct(r.delta)}${r.worse ? ' ⚠ 悪化>10%' : ''} |\n`;
} else {
  md += `| シナリオ | 指標 | 値 |\n|---|---|---|\n`;
  for (const r of perfRows) md += `| ${r.scenario} | ${r.label} | ${fmt(r.cur)} |\n`;
}
md += `\n(悪化の判定: +10% 超 かつ 絶対差が指標ごとの下限以上。ヒープは GC の揺らぎが大きいので参考値。)\n`;
const cm = (n, k) => cur[n] && cur[n].metrics[k];
md += `\n## 補足指標\n\n| シナリオ | fps(SwiftShader) | ヒープ増加(MB/計測中) | 写真素材 |\n|---|---|---|---|\n`;
for (const n of names.filter((x) => x.startsWith('mode:'))) md += `| ${n} | ${fmt(cm(n, 'fps'))}${opt.ref ? ` (ref ${fmt(results.ref[n].metrics.fps)})` : ''} | ${fmt(cm(n, 'heapGrowthMB'))} | ${cm(n, 'photoLine') || '-'} |\n`;
if (Object.keys(shotDiffs).length) {
  md += `\n## スクリーンショット差分 (pixelmatch, threshold 0.1)\n\n| ワールド | ${opt.ref ? '現在 vs ref 差分% | 判定 | ' : ''}ノイズ(現在)% | ${opt.ref ? 'ノイズ(ref)% | ' : ''}差分PNG |\n|---|${opt.ref ? '---|---|' : ''}---|${opt.ref ? '---|' : ''}---|\n`;
  for (const [m, r] of Object.entries(shotDiffs)) md += `| ${m} | ${opt.ref ? fmt(r.diffPct) + (r.note ? ` (${r.note})` : '') + ' | ' + (r.diffPct == null ? '-' : r.diffPct > Math.max(5, 10 * Math.max(r.noiseCur || 0, r.noiseRef || 0)) ? '⚠ 見た目が大きく変化 (要目視)' : r.diffPct > Math.max(0.5, 5 * Math.max(r.noiseCur || 0, r.noiseRef || 0)) ? '小変化' : '同等') + ' | ' : ''}${fmt(r.noiseCur)} | ${opt.ref ? fmt(r.noiseRef) + ' | ' : ''}${r.diffPng || '-'} |\n`;
  md += `\nノイズ = 同一版・同一固定状態で 10 フレーム空けて撮った2枚の差 (雲・風・LED点滅などの時間変化)。差分%がノイズを大きく超えれば見た目が変わっている。\n`;
}
// ---------- 回帰チェック (二重ループ・地面・診断・決定性) ----------
const rv = (k, n) => results[k][n];
md += `\n## 回帰チェック\n\n### XRフレームの外での描画・シミュレーション (二重ループ)\n\n| シナリオ | 現在: XRフレーム / 外で描画 / 合間に sim 進行 | ${opt.ref ? 'ref: 同 | ' : ''}\n|---|---|${opt.ref ? '---|' : ''}\n`;
const loopCell = (r) => (r && r.metrics.loopXrFrames != null ? `${r.metrics.loopXrFrames} / ${r.metrics.renderOutsideXr} / ${r.metrics.simOutsideXr}${r.metrics.renderOutsideXr || r.metrics.simOutsideXr ? ' **NG**' : ''}` : '-');
for (const n of names) if (rv('cur', n) && rv('cur', n).metrics.loopXrFrames != null) md += `| ${n} | ${loopCell(rv('cur', n))} | ${opt.ref ? loopCell(rv('ref', n)) + ' | ' : ''}\n`;
md += `\n### 地面が見えるか (VRワールド)\n\n| シナリオ | 現在: 地面 / 消した時の下側の変化% (ノイズ%) | ${opt.ref ? 'ref: 同 | ' : ''}\n|---|---|${opt.ref ? '---|' : ''}\n`;
const gCell = (r) => (r && r.metrics.ground ? `${r.metrics.ground} / ${fmt(r.metrics.groundPixelPct)} (${fmt(r.metrics.groundNoisePct)})${r.failures.some((f) => /地面|描く順/.test(f)) ? ' **NG**' : ''}` : '-');
for (const n of names) if (rv('cur', n) && rv('cur', n).metrics.ground) md += `| ${n} | ${gCell(rv('cur', n))} | ${opt.ref ? gCell(rv('ref', n)) + ' | ' : ''}\n`;
if (rv('cur', 'diag')) {
  const d = rv('cur', 'diag');
  md += `\n### ?diag\n\n- 現在: ${d.ok ? 'PASS' : 'FAIL'} (判定 ${fmt(d.metrics.verdict)}・${fmt(d.metrics.frames)} フレーム・dupFrames ${fmt(d.metrics.dupFrames)}・?diag で増えるリスナー ${fmt(d.metrics.diagListeners)})${opt.ref ? `\n- ref: ${rv('ref', 'diag').ok ? 'PASS' : 'FAIL'}` : ''}\n`;
}
let physCmp = null;
if (rv('cur', 'physics')) {
  const c = rv('cur', 'physics');
  md += `\n### 決定性 (MR 自動 → 手動, 固定 dt 1/72s × ${PHYS_N} XRフレーム, 乱数固定)\n\n- 現在: 同じ版の2回の差 位置 最大 ${fmt(c.metrics.selfDevM)}m / ヨー ${fmt(c.metrics.selfDevYaw)}rad → ${c.ok ? 'PASS' : '**FAIL**'}\n`;
  if (opt.ref && rv('ref', 'physics')) {
    const r = rv('ref', 'physics');
    md += `- ref: 同じ版の2回の差 位置 最大 ${fmt(r.metrics.selfDevM)}m (${r.metrics.selfDevM === 0 && r.metrics.selfDevYaw === 0 ? '決定的' : r.metrics.selfDevM == null ? '比較できず' : '非決定的'}${r.ok ? '' : ' / ref は他の判定で FAIL'})\n`;
    const a = c.data && c.data.traj, b = r.data && r.data.traj;
    if (a && b) {
      const all = trajDev(a, b), au = trajDev(a, b, 0, 300), ma = trajDev(a, b, 300);
      physCmp = { pos: all.pos, yaw: all.yaw, autoPos: au.pos, manualPos: ma.pos, at: all.at };
      md += `- 参考 (判定なし): 現在 vs ref の軌跡の差 位置 最大 ${all.pos.toFixed(3)}m (自動区間 ${au.pos.toFixed(3)} / 手動区間 ${ma.pos.toFixed(3)}), ヨー最大 ${all.yaw.toFixed(3)}rad。二重ループの修正などでシミュレーションの進み方が変わると差が出る\n`;
    }
  }
}

md += `\n## エラー詳細\n\n`;
for (const t of targets) for (const n of names) {
  const r = results[t.key][n];
  const e = r.errors; if (!e) continue;
  const lines = [...e.console.map((x) => 'console.error: ' + x), ...e.pageErrors.map((x) => 'pageerror: ' + x.split('\n')[0]), ...(e.frameErr && e.frameErr.n ? [`frameErr ×${e.frameErr.n}: ${e.frameErr.last}`] : []), ...e.blocked.map((x) => '外部通信: ' + x), ...e.warnings.map((x) => 'warning: ' + x)];
  if (lines.length) md += `**[${t.key}] ${n}**\n${lines.map((l) => '- ' + l).join('\n')}\n\n`;
}
md += `\n## 各シナリオのメモ (現在)\n\n`;
for (const n of names) if (cur[n].notes.length) md += `**${n}**\n${cur[n].notes.map((l) => '- ' + l).join('\n')}\n\n`;
fs.writeFileSync(path.join(OUT_DIR, 'report.md'), md);
fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify({
  generated: new Date().toISOString(), ref: opt.ref, frames: opt.frames, targets: targets.map((t) => ({ key: t.key, label: t.label })),
  results, perf: perfRows, shotDiffs, physCmp, summary: { failed: failed.map(([n]) => n), refFailed: refFailed.map(([n]) => n), worse: worse.map((r) => `${r.scenario}:${r.metric}`) },
}, null, 2));

console.log(`\nレポート: ${path.relative(process.cwd(), path.join(OUT_DIR, 'report.md'))}`);
console.log(`所要 ${Math.round((Date.now() - t00) / 1000)}s / 失敗 ${failed.length} / 悪化 ${worse.length}${refFailed.length ? ` / ref側の失敗 ${refFailed.length}` : ''}`);
process.exit(failed.length ? 1 : 0);
