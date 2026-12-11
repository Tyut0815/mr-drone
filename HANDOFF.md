# 引き継ぎメモ（Claude Code 向け）

このリポジトリの作業を Claude Code（Chat / Cowork / Code）で引き継ぐための現状まとめです。2026-12-11 時点。

## 1. いまの状態

| 区分 | 版 | コミット | 場所 |
|---|---|---|---|
| 公開中 | v1.7-rc | `323477c` | `main` → GitHub Pages（https://tyut0815.github.io/mr-drone/） |
| 未公開の候補 | v1.8 候補（画面上の版表示はまだ `v1.7-rc`） | `claude/project-thread-ywvgds` の先頭（`45f6ff1` にこのメモを足したもの） | 候補ブランチ |

- アプリ本体は `index.html` 1ファイル（Three.js r170・WebXR。Meta Quest 向け、PC ではプレビュー表示）。ビルドは不要で、そのまま配信されます。
- 版表示は `index.html` の `const APP_VERSION = '…'`（開始画面の右下に出る）。
- **公開（`main` への反映と Pages）は、持ち主の「公開して」の返事を待ってから行う決まりです。** 候補ブランチへの push と自動テストは自由に行って構いません。

### v1.8 候補で v1.7-rc から増えたもの

- **コントローラーの振動**: 衝突・減点（補助表示のみ）・不合格・残り時間わずか（補助表示のみ）・着陸／合格の5種類。お手本の飛行中は鳴らない。開始画面の「振動」チェック、`?haptics=0|1`、`localStorage` の `mrdrone.haptics`。コードは `hap` / `haptic` / `hapticEv` / `hapticsSet` / `hapticCancel` 付近。
- **壊れた保存データへの備え（6件）**: 記録の行の修復（`recSanitize`）、記録ボードの例外（`RB_MET` / `rbDedName` / `rbStat`）、壊れた最新の軌跡のときは古い軌跡へ（`rpFetchLatest`）、ベスト得点の範囲（`exBestAll`）、再生の読み込み中に Esc／ゲームパッドの Back で取り消し、`?peerport` の検証。
- **使いやすさ**: 入力欄のプレースホルダーの濃さ、観戦一覧のキーボード操作、診断カード・記録ボードの読み上げ。
- **自動テスト**: `robust`（壊れた保存・おかしな URL・キーの連打・入退場の繰り返し）と `haptics` を追加。GitHub Actions で 26 本すべて合格（`45f6ff1`）。

## 2. ブランチの役割

| ブランチ | 先頭 | 役割 |
|---|---|---|
| `main` | `323477c` | 公開版。GitHub Pages の配信元。 |
| `claude/project-thread-ywvgds` | v1.8 候補 | 作業ブランチ（v1.7-rc もここで作った）。 |
| `v1.6-candidate` | `2e53c29` | v1.6-rc。自動テストの比較元（`--ref 2e53c29`）に使っているので消さない。 |
| `v1.5-candidate` | `f66abcf` | v1.5（戻し先の候補）。 |
| `wip-v1.4` / `wip-v1.3` | `30eb8a4` / `6b1c65b` | 過去の版の記録。 |
| `wip-v1.1-menu` / `wip-v1.0-audit` | `a212ca3` / `db54c0c` | 古い作業の記録。 |

## 3. 公開と戻し方（持ち主の了承を得てから）

v1.8 候補を公開するとき:

1. 候補ブランチで `APP_VERSION` を `'v1.8'`（または `'v1.8-rc'`）にして commit・push し、自動テストが通るのを待つ。
2. `main` を候補ブランチの先頭へ早送りする（`git push origin <候補の先頭>:main`。`main` は候補の祖先なので早送りになる）。
3. Pages の配信を確認する: `gh api "repos/tyut0815/mr-drone/deployments?environment=github-pages"` の最新と、その `/statuses` が `success`。

戻すとき（いずれも `main` を指定コミットへ戻す。過去の履歴は消えない）:

- v1.7-rc へ: `main` → `323477c`
- v1.5 へ: `main` → `f66abcf`

戻しは `main` の巻き戻し（force push）になるので、必ず持ち主に確かめてから行います。

## 4. 自動テストの回し方

- **GitHub Actions**（`.github/workflows/qa.yml`）: `claude/**` と `v1.*-candidate` への push（`index.html` / `tools/qa/**` / ワークフローが変わったとき）と手動実行で走ります。ヘッドレス Chrome 131 ＋ WebXR エミュレーション（iwer）で、v1.6-rc（`2e53c29`）と比べます。所要 20 分前後。
- 結果の見方: `gh api "repos/tyut0815/mr-drone/actions/runs?branch=<ブランチ>&per_page=1"` で run を探し、`gh api repos/tyut0815/mr-drone/actions/runs/<id>/jobs` → `.../actions/jobs/<job id>/logs` のログ末尾に `report.md` の中身（各シナリオの OK / FAIL / SKIP と所要）が出ます。成果物（スクリーンショット）は `qa-out`。
- 手元で回す場合: `cd tools/qa && npm install` の後 `node tools/qa/run.mjs --ref 2e53c29`。Chrome は環境変数 `QA_CHROME` で指定（詳しくは `tools/qa/README.md`）。
- 構文だけの確認: `index.html` の `<script type="module">` の中身を取り出して `node --check`。
- 新機能のシナリオは比較元に機能が無いと SKIP になります（失敗ではない）。

## 5. 実機（Quest）で見ること

自動テストでは分からない見た目・快適さ・実機の性能だけを見ます。v1.8 候補は公開しないと Quest では試せません。

| 表 | 時間 | 内容 |
|---|---|---|
| `tools/qa/CHECKLIST.md` | 約6分 | v1.6 までの基本（MR・自然・試験場・診断レポート） |
| `tools/qa/CHECKLIST-v1.7-add.md` | 約7分 | v1.7 の追加（再生のスティック表示・風「強」・ゲームパッド・記録の書き出し・字幕の大きさ・区間練習・注意書き） |
| `tools/qa/CHECKLIST-v1.8-add.md` | 約2分 | v1.8 候補の追加（振動・壊れた記録への備え） |

実機の確認はまだ一度も済んでいません（v1.6 以降）。

## 6. 残作業と未確認のこと

- **持ち主の返事待ち**: v1.8 候補を公開するか。
- **実機で確かめたい仮説**: 視野の端のぼやけ（foveation 最大の影響）、自然の世界の fps、遠くの木のちらつき、VR で名札が丘を透けて見えるか。
- **実機が要る改良案**（未着手）: 座ったままの操作、試験の声出し（呼称）の採点、夜間・目視外の練習、GNSS が切れたときの練習。
- **ライセンス**: 持ち主の方針で「ひとまず付けない」（LICENSE 無し）。素材は Poly Haven（CC0）、three.js・PeerJS は MIT。出典は `README.md` に記載。
- **非公式の注記**: 開始前の注意と `README.md` に「非公式で、講習・試験の代わりにはならない」旨を記載済み。消さないこと。

## 7. 作業の決まりごと

- `main` と Pages は持ち主の「公開して」の後だけ触る。候補ブランチで作業し、自動テストを通してから知らせる。
- 実装はサブエージェントに任せ、監査・修正は別のサブエージェントで行い、メインは設計とレビューに回る（持ち主の希望）。
- 報告は日本語で、短く。
- 定期的に動くルーチン（cron など）は置いていません。
