# mr-drone 自動QAハーネス

`index.html`（Three.js 0.170・WebXR）を、ヘッドレス Chrome ＋ WebXR エミュレーション（Meta の [iwer](https://github.com/meta-quest/immersive-web-emulation-runtime)、Quest 3 プロファイル）で動かして確認する仕組みです。ネットには出ません（外部通信は全て遮断し、three だけ `node_modules/three` から返します）。`index.html` には一切手を入れません（`?debug` の `window.__drone` を使います）。

## 使い方

```sh
cd tools/qa && npm install          # 初回のみ
node tools/qa/run.mjs                              # 作業ツリーだけ
node tools/qa/run.mjs --ref 6b1c65b                # 作業ツリー と 指定コミットを比較
node tools/qa/run.mjs --only mode:nature           # 1シナリオだけ (--only mode で mode:* 全部)
node tools/qa/run.mjs --frames 300 --cap 40        # 計測フレーム数 / 1シナリオの計測の打ち切り秒
```

- Chrome は環境変数 `QA_CHROME` で指定（既定: `/tmp/claude-0/chs/.../chrome-headless-shell`）。`--use-angle=swiftshader` で描くので GPU は不要です。
- 出力は `tools/qa/out/`（git 管理外）: `report.md` / `report.json` / `shots/{cur,ref}/*.png` / `diff/*.png`。`--ref` を付けると `git archive` で `out/ref-<sha>/` に展開して同じシナリオを走らせます。
- 終了コード: 現在の版でシナリオが1つでも失敗したら非0。性能の悪化（+10%超）はレポートに ⚠ で出すだけで失敗にはしません。ref 側の失敗も参考表示のみです。
- 全体で 10 分以内（`--ref` あり）を目安にしています。

## 何を見るか

| シナリオ | 内容 |
|---|---|
| `boot` | 読み込み、`console.error`・`pageerror` が無い、`__drone` とバージョン表示、4つのプレイ方法カード、エミュレートした immersive-ar が使える |
| `mode:mr` `mode:nature` `mode:exam` `mode:mrexam` | 開始画面の本物のカード → 開始ボタンで XR セッション開始 → 対象ワールドに入る → 30 フレームの暖機後、最大 300 フレーム計測。エラー（console / pageerror / `frameErr`）、描画呼び出し、三角形、geometries / textures、JSヒープ、フレーム時間。自然は写真素材（`vrPhotoLine`）が全部 ✓ になることも確認 |
| `input` | MR でコントローラー操作: X で HUD、B で離陸、A で自動/手動、右スティック前で前進、左スティック右で旋回、B で着陸 |
| `multi` | 実通信はしない。「みんなで」でルーム名が空だと開始できないこと、保存済みルーム名があってもソロ開始では通信コード（PeerJS・WebSocket・RTC）が一切動かないこと |
| スクリーンショット | 各モード計測後に `dbg.freeze` で状態を固定して 2 枚撮り、同一版内の差（ノイズ）と、`--ref` 時は版どうしの差を pixelmatch で出す。差分%がノイズを大きく超えたら見た目が変わっている |

フレーム時間は 2 種類出します。「JS」は XR フレームコールバックの所要時間、「GL同期込み」は直後に `readPixels` で描画完了まで待った時間（SwiftShader の描画負荷の代理）。同じ版を2回走らせても絶対値は 10〜25% ほどゆらぐので（CPU負荷の影響）、±25% 以内の差は誤差とみなし、三角形・描画呼び出し・textures など決定的な数字を優先して見てください。ヘッドレスでは JS 側は 1ms 前後で差が出にくく、重さの違いは「GL同期込み」と三角形・描画呼び出しに出ます。

## 何が見られないか

- **実機の性能**: SwiftShader は CPU 描画です。ms の絶対値は Quest の値ではありません（版どうしの相対比較にだけ使ってください）。GPU 帯域・フィルレート・発熱・ASW/foveation も見られません。ビューポートは速度のため 480x270 です。
- **パススルー・実空間**: iwer は平面検出・メッシュ・深度を持ちません（`@iwer/sem` は未使用）。MR は部屋の箱（フォールバックの部屋）で動き、実際の壁・家具・オクルージョンは確認できません。
- **深度センシング**: three r170 は `depth-sensing` 有効時に XRWebGLBinding のレイヤー機能を前提にしますが、iwer では動かないため、エミュレート側の対応機能から `depth-sensing` と `layers` を外しています（深度オクルージョンの経路は未検証）。アプリの要求自体は `optionalFeatures` に残ります。
- **実トラッキング**: 頭と手の動きは固定（頭 y=1.6m・正面）。ハンドトラッキング、アンカー（MR試験のコース固定）、共有スペース、リセンターは確認できません。
- **マルチプレイ**: PeerJS はネットが必要なので、通信そのものは検証しません。
- **音声**: 試験員の音声・風音などは確認しません。
- **スクリーンショットは「その時の左目相当の1枚」** で、立体視の見え方・視野周辺の暗転（快適モード）などの細部までは保証しません。雲・LED点滅などで 0.1% 前後は常にゆらぎます。

## ファイル

- `run.mjs` … CLI・レポート生成
- `lib/scenarios.mjs` … シナリオ本体 / `lib/browser.mjs` … Chrome 起動・外部通信遮断 / `lib/server.mjs` … 静的サーバー
- `xr-inject.src.js` … iwer の注入と計測フック（実行時に esbuild で `out/xr-inject.js` へ）
