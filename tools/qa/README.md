# mr-drone 自動QAハーネス

`index.html`（Three.js 0.170・WebXR）を、ヘッドレス Chrome ＋ WebXR エミュレーション（Meta の [iwer](https://github.com/meta-quest/immersive-web-emulation-runtime)、Quest 3 プロファイル）で動かして確認する仕組みです。ネットには出ません（外部通信は全て遮断し、three だけ `node_modules/three` から返します）。`index.html` には一切手を入れません（`?debug` の `window.__drone` を使います）。

## 使い方

```sh
cd tools/qa && npm install          # 初回のみ
node tools/qa/run.mjs                              # 作業ツリーだけ
node tools/qa/run.mjs --ref 30eb8a4                # 作業ツリー と 指定コミット (v1.4) を比較
node tools/qa/run.mjs --only mode:nature           # 1シナリオだけ (--only mode で mode:* 全部、--only wind3 で wind3:* 全部)
node tools/qa/run.mjs --frames 300 --cap 40        # 計測フレーム数 / 1シナリオの計測の打ち切り秒
```

- Chrome は環境変数 `QA_CHROME` で指定（既定: `/tmp/claude-0/chs/.../chrome-headless-shell`）。`--use-angle=swiftshader` で描くので GPU は不要です。
- 出力は `tools/qa/out/`（git 管理外）: `report.md` / `report.json` / `shots/{cur,ref}/*.png` / `diff/*.png`。`--ref` を付けると `git archive` で `out/ref-<sha>/` に展開して同じシナリオを走らせます。
- 新機能のシナリオ (`wind3:*` `replay` `gamepad` `recio` `pace` `section` `haptics`) は、機能が無い版 (`--ref` の旧版) では **SKIP** (判定しない) になる。現在の版で機能が見つからない時は失敗。
- GitHub Actions (`.github/workflows/qa.yml`) は `--ref 2e53c29` (v1.6-rc) と比較して走らせる (checkout は `fetch-depth: 0`)。
- 終了コード: 現在の版でシナリオが1つでも失敗したら非0。性能の悪化（+10%超）はレポートに ⚠ で出すだけで失敗にはしません。ref 側の失敗も参考表示のみです。
- 全体で 6 分以内（`--ref` あり）を目安にしています。
- 実行順: シナリオごとに cur → ref と ref → cur を交互に入れ替えます（2番目に走る側だけがキャッシュ・JIT・CPU温度の影響を受け続けないように）。
- 後始末: シナリオがタイムアウト（5分）したら、そのシナリオが開いたブラウザーのコンテキストを必ず閉じます。例外・Ctrl+C でも Chrome と静的サーバーを止めます（keep-alive の接続も切る）。
- 決定性のための固定: `Math.random` はシード付きの乱数に置き換えています（自動飛行の行き先などが毎回同じ）。`?debug` は `?diag` も有効にするので、現在の版（v1.5 以降）は計測中に診断の軽い集計も動いています（ref が v1.4 なら ref には無い。差はフレームあたり数μs程度）。

## 何を見るか

| シナリオ | 内容 |
|---|---|
| `boot` | 読み込み、`console.error`・`pageerror` が無い、`__drone` とバージョン表示、4つのプレイ方法カード、エミュレートした immersive-ar が使える |
| `mode:mr` `mode:nature` `mode:exam` `mode:mrexam` | 開始画面の本物のカード → 開始ボタンで XR セッション開始 → 対象ワールドに入る → 30 フレームの暖機後、最大 300 フレーム計測。エラー（console / pageerror / `frameErr`）、描画呼び出し、三角形、geometries / textures、JSヒープ、フレーム時間。自然は写真素材（`vrPhotoLine`）が全部 ✓ になることも確認 |
| `input` | MR でコントローラー操作: X で HUD、B で離陸、A で自動/手動、右スティック前で前進、左スティック右で旋回、B で着陸 |
| 二重ループ（`mode:*` `input` `physics` に組み込み） | XR表示中に `renderer.render` が XRフレームのコールバックの**外**で呼ばれた回数と、XRフレームの合間に `sim.t` が進んだ回数を数え、どちらかが 1 以上なら失敗。アプリのフレーム処理が XR のループ以外（window の rAF 列など）からも動いている＝シミュレーションと描画が二重に進んでいる。v1.4 (30eb8a4) は XRフレームと同数だけ外で描画して失敗する |
| 地面（`mode:nature` `mode:exam`。パススルーでない VRワールドなら自動） | 視点の真下にある大きな不透明メッシュを地面とみなし、(1) 地面が `depthWrite=false` のとき、それより**後**（three と同じ groupOrder→renderOrder の順）に描く全面の背景（BackSide か半径 1km 以上・不透明・深度テストあり）があれば失敗、(2) 固定した画面で地面だけを一時的に消し（layers）、画面下側45%の画素が 1%（かつノイズの3倍）以上変わらなければ「地面が見えていない」で失敗。v1.4 の試験場（空 500 > 地面 -900）は両方で失敗する |
| `diag` | `?diag` で MR を 150 フレーム → セッション終了 → 診断レポートカードが出る、本文の「総合判定: 」の行、末尾「■ JSON」の JSON が解析でき `schema: 2`・verdict が行とカードの表示に一致、報告内のエラー 0、localStorage に保存、読み直すと「前回の報告」カード。続けて**パラメータ無し**で開き直し、カードも `__drone` も無い・`console.error` が元のまま・window に `unhandledrejection` のリスナーが無い（CDP で ?diag 時と比較）、セッションを開始・終了してもカードが出ず保存も上書きされない |
| `physics` | 決定性。XRフレームに渡す時刻を固定の 1/72 秒刻みにし、乱数のシード・自然のシード (`natSetSeed`) を固定、入力は XRフレーム番号で決めたスクリプト（30 で B 離陸 → 自動飛行 → 300 で A 手動 → 前進・旋回・斜め）。MR を 600 XRフレーム走らせて位置・ヨーを記録し、**同じ版を2回**走らせた差が 1e-6 を超えたら失敗。`--ref` 時は現在 vs ref の軌跡の差を参考値としてレポートに出す（判定はしない。二重ループの修正で v1.4 とは進み方が正しく変わるため） |
| `multi` | 実通信はしない。「みんなで」でルーム名が空だと開始できないこと、保存済みルーム名があってもソロ開始では通信コード（PeerJS・WebSocket・RTC）が一切動かないこと |
| `soak` | 長時間遊んだ時に増え続けるものが無いか。**Phase A**: MR → MR試験 → 自然 → 試験場 → MR を `vrRequestWorld(WORLD_NEXT[id])` で4周 (一周目で写真素材の読み込みを待つ)。二周目の後 (S1) と四周目の後 (S3) を比べ、geometries / textures / programs / シーンの Object3D 数 / window・document の event リスナー (CDP) / 生きている setInterval のどれかが増えたら失敗。一周目→二周目の `programs +2`（自然の2回目の訪問で写真素材の材質が遅延コンパイルされる。以降は増えない）は有限のウォームアップなので note に出すだけ。JSヒープ (GC 後) は +15% または +8MB 超で注意 (警告のみ)。**Phase B**: セッション終了 → 開始ボタンで再開始 (診断カードは「閉じる」で閉じる) → 自然に入って MR に戻る → 終了、を3回。1回目と3回目の終了後 (開始画面) を同じ項目で比べる。各セッションで二重ループ (XRフレーム外の描画・sim の進行) も判定。`?debug` が使う `window.__qaTimers` (xr-inject の setInterval/setTimeout の計数) を使う |
| `natdet` | 自然ワールドの決定性。別コンテキストのページを2つ開き、それぞれ乱数・`natSetSeed(12345)` を固定して MR → 自然 → 写真素材が揃うまで待ち、(1) `terrainHeight` / `vrGround` の 41×41 格子 (±300m)、(2) `vrw` の配置配列 (木の座標・高さ)、(3) `vrw.group` 内のメッシュ類の位置・スケール・頂点数・頂点のサンプル・`InstancedMesh` の行列、(4) シーン内の geometry の内訳 を 1e-4 に丸めて sha1 にし、2回で違えば失敗 (最初に違った所を表示)。吹き流し・雲は風と時間で動くので行列を除外。指紋と geometry の内訳 (名前・型・頂点数) は note / metrics に出る。`--ref` で旧版と同じ指紋か比べられる (`natSetSeed` が無い版はシード固定を飛ばす) |
| `netfail` | マルチプレイの異常系。偽の PeerJS (`window.Peer` を addInitScript で差し込む。アプリは既にあれば CDN を読まない。実通信なし) で観戦参加し、(a) 再接続がスロット衝突 (`unavailable-id`) で失敗したら、そのIDを諦めて**新しい Peer** で入り直す (10秒以内)、(b) サーバー到達不能の間の `reconnect()` は指数バックオフ (2,4,8,15,15…秒) で、20秒で約4回 (8回超で失敗。`disconnected` のたびに `reconnectAt` が now+500ms に戻ると 25回前後)、(c) シグナリングが open でない間 (`disconnected=false` かつ `open=false`) に `connect()` を呼ばない、を判定。偽 Peer の呼び出しは `window.__fakePeer` に記録 |
| `overlay` | 試験場 (VR) と MR試験の床の透明な重ね物の描く順。three r170 の透明パスは groupOrder → renderOrder → 奥行き順で、どれも深度を書かないので重なりは描く順だけで決まる。区画の塗り (`exZonePen/Fail` `mrxZonePen/Fail`) < 縁取り (`mrxCasing`) < 外枠 (`mrxOutline`) < 補助 (`exTarget` `exShadowDot` `mrxTarget` `mrxShadowDot`) の順より前に描かれる組、同順位の組を失敗にする (全組を note に出す)。機体のブロブ影 (`__drone.shadow`) が区画の塗りより後かは note のみ |
| `xrvis` | XRセッションの可視状態 (iwer の `updateVisibilityState`)。(a) MR・着陸中・手動で `visible-blurred` を6秒: モード・状態が変わらず `sim.t` が進まない (停止)。`visible` に戻してもモード・着陸のまま (ボタンの誤発火・自動離陸なし) でシミュレーションは再開。(b) `hidden` で `audio.ctx.state` が `suspended`、`visible` で1秒以内に `running`、`unhandledrejection` なし |
| `onepass` | 透明+両面 (`DoubleSide`) の材質は three r170 が毎描画 2パス + `material.needsUpdate=true` (プログラムの再解決・割当) にする。表示中のメッシュに `forceSinglePass` の無い透明+両面があれば失敗 (MR着陸中・飛行中・自然・試験場)。MR で離陸して 120 XRフレーム飛ぶ間の `needsUpdate=true` の回数 (`Material.prototype` の setter を包んで数える) が 0.5/フレームを超えても失敗 |
| `natfx` | 自然の見た目の更新 (`natFrameBody`) が例外で止まった状態 (`nat.fxOff=true`) でも、写真素材の GPU 転送が進んで全部 ✓ になること (素材の取得を 9 秒遅らせ、世界ができてから `fxOff` を立てる)。続けて MR → 自然に入り直すと `nat.fxOff` が false に戻ること |
| `natenter` | 自然への初回入場で低ポリの木・雲・グラデーションの空が見えないこと。XRフレームごとに `fade.a` / `world.id` / `vrPhotoMask()` を記録し、暗転が明けた最初のフレームで mask===15 (写真が全部適用済み)、完全な暗転が 4.5 秒以内。続けて空の写真 (`sky_land_4096.jpg`) を 8 秒遅らせても暗転は 4.5 秒以内に明け、写真は後から適用される。暗転の長さは metrics に出る |
| `wind3:exam` | 風「強」(v1.7、4段階目)。(a) `?wind=3` で開くと `ex.wind===3`・開始画面の `#windsel` が "3"、`C.EX_WIND[3]=[2.0,1.0]`・`C.NAT_WIND_MEAN=[0,1,2.5,4.0]`、`exSetWind(4 / -1 / 'x')` は false (exWindLv は非公開なので戻り値で見る)、試験場に入っても 3 のまま。(b) `exCycleWind` を 3 から4回で 0→1→2→3 (3 の次は 0)・`mrdrone.wind` に保存。(c) 風 強で 1P (ピルエットホバリング。約45秒で最短・不合格区画が半径 2.5 m で最も狭い) のお手本 (`exDemoToggle`) を最後まで: 結果が「お手本」(res=3)、位置の NaN なし、飛行中に不合格区画 (`exZoneRaw`=2) へ 0 フレーム、ホバリング区間の H からの距離 ≤ 1.0 m、最大風速 ≥ 1.5 m/s。お手本の減点は note (⚠) のみ。(c2) フリー練習 (位置安定 ON) で 2 m まで手動で浮上 → 8 秒ホバリング: 水平のずれ ≤ 1.0 m・高さ ≤ 0.5 m。固定時計 50ms/XRフレーム (アプリの dt の上限) でシミュレーションを速く進める。実測値は metrics / note に出す |
| `wind3:nature` | 自然の風「強」・位置安定 ON (`natSetSeed(12345)`)。B 離陸 → A 手動 → 離陸高度 (約 3 m) で 5 秒: 水平のずれ ≤ 1.5 m。左スティック上 (モード2) で 70 m まで上昇 → 6 秒: 水平のずれ ≤ 10 m (60 m 以上は風 ×2 で突風の山が位置安定の上限を少し超える仕様。許容は保守的で、実測を note に出すので詰めてよい)。風速の平均が 3 m で 1 m/s 超・70 m で 3 m の 1.2 倍超 (高度の増しが効く)、NaN なし、ホバリング中に飛行状態のまま。最後に `natCycleWind` ×4 で 3→0→1→2→3・保存 |
| `replay` | 試験場の再生 (v1.7 の再生パネルのスティック表示)。1P のお手本で軌跡を作り (`rpPickLatest()` はお手本を返さないので `rec.lastDemo`)、`exDemoStop` → `rpStart` → 組み立て (RP_STAGES) が 30 秒以内に終わる (`rp.on`)、シーク・速さ・一時停止・事象への移動・幽霊の切替で `rp.t` が範囲内・`rec.err` (rpFrame の例外の数) が増えない。スティック表示: `rpStickXY` / `rpPanelDraw` は非公開なので、記録の指令 (S[8..11]) を全標本で書き換えて描かせ、パネルのキャンバス (`rp.pctx`) の黄色の点 (今の位置) の重心をゲージごとに期待値と比べる (±2.5px)。モード2 (左=旋回・昇降 / 右=左右・前後)・モード1 (左=旋回・前後 / 右=左右・昇降。`#stickmode` の change で切替)・NaN→0 と範囲外→±1。`rpExit` で `rpRoot` / `rpPanel` が消える |
| `gamepad` | PC (XR 非提示) のゲームパッド (Gamepad API)。(1) `?padaxes=3,-2,0,-1` → `pad.map`、`padParseAxes` の不正値 (3個・文字・3桁・空) は null、`padAxes` の並べ替え・反転・Y の向き・NaN→0・範囲外→±1。(2) `isSessionSupported` を false にして (iwer の注入の後に差し替え) 開始画面を PCプレビューの経路にし、偽の `navigator.getGamepads` (標準配置 1台 + 無視されるべき `xr-standard` 1台) と `gamepadconnected` で操作: `xr-standard` の B・スティックは効かない、B (1) で離陸、A (0) で自動→手動、モード2 の左スティック上 (軸1=-1) 1 秒で 0.2 m 以上上昇、Back (8) で終了メニュー (`xit.open`)、B で閉じて離着陸はしない、十字キー左 (14) + スティックを押したまま `gamepaddisconnected` → `pad.idx=-1`・押下中のキー (`keys` / `pad.held`) が残らない・`input.lx=0`・旋回が止まる (0.8 秒で ≤ 0.02 rad) |
| `recio` | 記録の書き出し・読み込み (JSON) と 試験員の指示をもう一度 (`exRepeat`)。`__drone.recImportObj` が無い版は SKIP。ページの中で受験者「QA記録」の要約 2 件 (2S: 指標に `stops` / 1P: 軌跡つき) + 軌跡 1 件 (`recPack` → base64) + ベスト得点のファイルを `recExportObj` で作り、(1) 開始画面のファイル入力 (`#recFile` に `setInputFiles`) で読み込む: 知らせが「記録を 2 件読み込みました」、本物の IndexedDB (`store.mode='idb'`) にその受験者の要約 2 件・軌跡 1 件・hasTrack、ファイル入力が空に戻りボタンが有効、`mrdrone.exbest:QA記録` に統合。(2) 同じファイルをもう一度 (ファイル入力・`recImportObj`): 全部重複 (added 0・dup 2)・IndexedDB の行数が変わらない。(3) 不正なファイル (未知のキー・schema 2・点が範囲外の行だけ・指標に `__proto__`): 何も足さない、全体の形の違いは ok=false、行の不正は bad に数える、`Object.prototype` が汚染されない、IndexedDB の行数が変わらない。(4) `recExportAll` に読み込んだ行と軌跡が入り、その出力が `recImportCheck` を bad 0 で通る。「記録を書き出す」ボタンのダウンロードのファイル名がこの端末の日付 (`mrdrone-records-YYYYMMDD.json`)・中身に読み込んだ行。(5) 試験場で受験者を QA記録 にして `storeRows` / `rbHist` / `rbStat().nAll` が 2、記録ボードの 3 ページを描いて例外なし、`rpPickLatest()` が読み込んだ軌跡の行を返し `rpStart` → `rp.on`・長さ (標本 200 = 9.95 s) が合う → `rpExit`、`rec.err` が増えない。(6) `exRepeat`: 指示が無ければ false、`exSay` の後に字幕を消してから呼ぶと字幕が直前の指示に戻る (`deskKeyDown('KeyJ')` も同じ)、`ex.log` の長さ・点数・結果・減点・`ex.say` は変わらない、記録ボード中は働かない、`PAD_BTN` の button 10 が `KeyJ` (`gamepad` シナリオは button 10 を押さないので干渉しない) |
| `pace` | 試験の時間の目安 (v1.7) と字幕の大きさ。`__drone.exPaceOf` / `capSizeSet` / `exCapLayout` と開始画面の `#capsel` が無い版は SKIP。(a) `?cap=2` で開くと `capSize=2`・`#capsel` が "2"・保存しない、選択肢が 標準/大/特大、`capSizeSet(3 / -1 / 'x' / '' / 1.5)` は false、`#capsel` の change で `mrdrone.capsize` に保存。(b) 読み込み直しで保存の値に戻る、不正な `?cap=9` `?cap=x` は無視、`?cap=0` は保存より優先 (保存は変えない)。(c) 全ての指示文 (`EX_TXT`) と長い字幕 (不合格の理由・減点の知らせ) を本物のキャンバスで割り付け: 3 つの大きさで、どの行も `CAP_MAXW` 以下・行数の上限 (2/3/3) 以下・背景の中・文字が欠けない、キャンバスの高さ 176/304/352 と板の縦の倍率、`exCapDraw` で描いた画素が左右の端の列・背景より下に無い、大きくして字が小さくならない。(d) `exPaceOf` の境界 (残り2割で「残りわずか」、制限ちょうどは超過でない、超えたら「時間超過」) と不正な値で null、試験の外の `exPace()` は null。(e) 試験場 (字幕 特大) で 1P のお手本を同じ乱数種で 2 回 (補助表示 = 目安あり / 本番表示 = 目安なし): 約 0.2 秒ごとの `exPace()` が進み (経過が戻らない・10 秒以上進む)、文面が「経過 m:ss / 制限 3:00」、NaN なし、`exPace` / `exPaceOf` / `exDrawHud` の前後で点数・減点・`ex.log`・結果・経過が変わらない、結果の後は null、2 回の得点・減点と、その回に増えた発言 (`ex.log` は回をまたいで直近 60 件を持ち越すので、始める前の最後の行より後だけ) が同じ。XR 中の字幕の板の上端が標準と同じ (下へ伸ばす) |
| `section` | 区間練習 (v1.7)。`__drone.exSecList` / `exSecCycle` / `exSecGo` などが無い版は SKIP。試験場で 1P の全体のお手本を飛ばして結果を覚える (固定時計 50 ms)。(b) 切替: パッドの button 11 (右スティック押し込み) が判定のある科目で `KeyK`・フリー練習で `Space`、`K` で区間 1「離陸・ホバリング」(手順 3・停止のまま・表示「区間練習：…」「B=開始 …」)、XR の左Y 1 秒長押しで区間 2 (離した時に科目が変わらない)、`exSecCycle` で最後の次は全体 (試験) に戻る、フリー練習では区間にならず左Y長押しは位置安定のまま。(c) 1P (離陸・ホバリング / ピルエット / 着陸) と 2X (離陸・ホバリング / 往復飛行 / 異常事態・緊急着陸) の全区間をお手本 (A) で: 空中の区間は区間の始まり (直前の手順の終点・高度・機首) に置かれて最初の指示を待つ、区間より前の手順を飛ばない、区間の最後の手順で終わる (後の手順は切り捨て、最後の区間は着陸まで)、発言が「お手本飛行を始めます / 区間練習を始めます。区間名 / … / 区間練習を終わります」で試験の終わりの発言なし、結果の表示「区間の減点 N 点（M 件）… もう一度」、掲示板のベストは -1・通しは 0、記録が始まらない、NaN・判定の例外なし。もう一度 (XR 左トリガー長押し / `U` / `exRestartHold`) で同じ区間がすぐ始まる (手動・始動済み・減点 0・回数 +1・空中の区間は始まりの位置で指示待ち)。2X の往復飛行は右 B で始める。1P の着陸は手動 (表示の確かめの減点を 1 つ入れて左スティック下で降ろす) で結果が出て、ベスト・通し・記録に残らない。(d) 区間を選んだまま Y 短押しで次の科目の全体になる。区間練習の前後で本物の IndexedDB の要約・軌跡の行数、書き込みの数、`mrdrone.exbest*`、`rec.last` / `rec.lastDemo` / `rec.err` が変わらない。(e) 最初と同じ乱数種で 1P の全体のお手本をもう一度: 得点・減点・手順・発言が最初と同じ、区間練習の発言なし、お手本の記録 (`rec.lastDemo`) は作られる。時間 (5 分) が足りなくなりそうな時は残りのお手本を省いて note に出す |
| `robust` | 壊れた保存・おかしな URL・キーの連打・入退場の繰り返しで、例外 (pageerror / console.error / `frameErr`)・NaN・戻らない状態・資源の増加が無いか。機能の無い部分 (区間練習など) は `--ref` では note で省く。(1) 同じオリジンのページ (アイコンの画像) で localStorage の `mrdrone.*` (comfort / wind / capsize / sticks / pilotname / exbest / `exbest:名前` / diag.last / room / mode) に型違い・巨大な文字列・JSON の断片・`__proto__`・範囲外の数・HTML を入れ、IndexedDB `mrdrone` に項目の欠けた要約・不正な ts / 科目 / id の行・壊れた軌跡の行を入れてから読み込む。開始画面が出る、設定が既定 (スティック 2・風は `C.EX_WIND_DEFAULT`・字幕 0・快適 ON) に戻る、受験者名は 16 文字・制御文字なし、ルーム名は 40 文字まで、ベスト得点は [0,100]、HTML が要素にならない、`Object.prototype` が汚染されない。A: XR で試験場 → 記録ボード → 壊れた軌跡の再生 (知らせで終わる) → 自然 → MR で `rec.err` が増えない。B: PCプレビュー (MR) → 試験場 → 記録ボード・再生 (悪意のある行で `rec.err` が増えたら注意の note)。(2) アプリが読む全ての `?` パラメータ (name / room / sticks / wind / cap / comfort / pad / padaxes / voice / sway / peer* / diag / mode / world) に空・巨大・Unicode・負・NaN・`<img onerror>` を入れて、HTML が要素にならない、ルーム名の欄が値をそのまま表示、不正な `?padaxes` は既定の並び。(3) PCプレビューの試験場 (window の rAF に固定 50 ms の時計) で、決まった種の乱数で全てのキー (K U J P B Esc Backspace Space 矢印 数字 …。Enter と N は除く) を押す・押しっぱなしにする・記録ボード / 再生 / 科目 / 区間の切替を混ぜて sim 10 秒。毎フレーム位置・速度・点数が NaN でない、Esc の連打で記録ボード・再生・終了メニューが閉じる、試験場のまま、押下中のキーが残らない、`rec.err`・判定の例外なし。その後 (区間練習の空中の区間などで飛んでいれば、暗転が明けて着陸するのを待ち、降りてこなければ `exResetDrone` で H に戻して止めてから `exSetItem`) 同じ乱数種・風・表示に戻した 1P のお手本が「お手本」(res 3) で 100 点。(4) XR (固定 50 ms) で 試験場 → 区間 → もう一度 → 記録ボード → 再生 → 終了 → ボードを閉じる → MR を 5 回: 1 回目と 5 回目の後の geometries / textures の増加が 5 以下、GC 後の JS ヒープの増加が 6 MB 以下 (数値は metrics と note) |
| `haptics` | コントローラーの振動 (v1.8 候補)。`__drone.hapticEv` / `haptic` / `hapticsSet` / `hapticsGet` / `hapticCount` と開始画面の `#hapsel` が無い版は SKIP。`hapticCount` (設定と片手ごとの 100 ms の間隔を通った回数。振動子が無くても数える) と、iwer のコントローラーの振動子 `hapticActuators[0].pulse` を XR 表示中に包んで記録した呼び出し ([手, 強さ, ms]。包めない iwer なら回数だけで判定し ⚠ の note) で見る。(0) 既定は ON・チェックあり・保存なし、`hapticsSet(false)` (保存なし) でチェックが外れ `haptic()` は false・数えない。(1) 試験場 (XR・固定 50 ms) で 1P のお手本 (補助表示) を最後まで: 振動 0 回・振動子 0 回、結果は「お手本」(res 3) で 100 点。(4) `haptic(0.5,80)` が両手に 1 回 (0.5, 80 ms)、すぐ後の 2 回目は間隔で false、`haptic(2,-5,'left')` は左手だけ・強さ 1・1 ms、`hapticEv('nope')` は鳴らない、`hapticEv('ded')` は 1 回。(2) 補助表示・手動で始動 (`exArmToggle`) し、着陸したまま 制限時間 (`ex.limit`) を縮めて本物の判定で「残りわずか」(期待 +2・0.3/40 ms) → 「制限時間超過」で不合格 (期待 +2 = 強く 2 回・0.9/150 ms が両手に。減点が同時に入った分は許容)、その後 何もしない 2 秒で増えない。(3) `?haptics=0` で OFF・チェックなし・保存なし、保存 `mrdrone.haptics='0'` でパラメータ無しならチェックなし、`#hapsel` の change で ON・`'1'` を保存、再び `?haptics=0` は保存より優先 (保存は `'1'` のまま)。その版で同じ不合格を起こしても振動 0 回・振動子 0 回、`haptic()` / `hapticEv('fail')` は false |
| スクリーンショット | 各モード計測後に `dbg.freeze` で状態を固定して 2 枚撮り、同一版内の差（ノイズ）と、`--ref` 時は版どうしの差を pixelmatch で出す。差分%がノイズを大きく超えたら見た目が変わっている |

フレーム時間は 2 種類出します。「JS」は XR フレームコールバックの所要時間、「GL同期込み」は直後に `readPixels` で描画完了まで待った時間（SwiftShader の描画負荷の代理）。同じ版を2回走らせても絶対値は 10〜25% ほどゆらぐので（CPU負荷の影響）、±25% 以内の差は誤差とみなし、三角形・描画呼び出し・textures など決定的な数字を優先して見てください。ヘッドレスでは JS 側は 1ms 前後で差が出にくく、重さの違いは「GL同期込み」と三角形・描画呼び出しに出ます。

## 何が見られないか（このハーネスでは確認できないこと）

まとめ:
- **実機の GPU コスト**（フィルレート・帯域・発熱・ASW・foveation）。SwiftShader の ms は版どうしの相対比較用。
- **パススルー**の見え方・明るさ・合成。
- **実トラッキング・平面・メッシュ・深度**（iwer に無い。MR は部屋の箱のフォールバック）。
- **マルチプレイの通信**（PeerJS・WebRTC・シグナリング。外部通信は全て遮断）。
- **快適さ・見た目の良し悪し**（酔い・快適モードの効き・質感・色）。スクリーンショットの差分と「地面が見えるか」は機械的な目安で、目視の代わりにはならない。

詳細:

- **実機の性能**: SwiftShader は CPU 描画です。ms の絶対値は Quest の値ではありません（版どうしの相対比較にだけ使ってください）。GPU 帯域・フィルレート・発熱・ASW/foveation も見られません。ビューポートは速度のため 480x270 です。
- **パススルー・実空間**: iwer は平面検出・メッシュ・深度を持ちません（`@iwer/sem` は未使用）。MR は部屋の箱（フォールバックの部屋）で動き、実際の壁・家具・オクルージョンは確認できません。
- **深度センシング**: three r170 は `depth-sensing` 有効時に XRWebGLBinding のレイヤー機能を前提にしますが、iwer では動かないため、エミュレート側の対応機能から `depth-sensing` と `layers` を外しています（深度オクルージョンの経路は未検証）。アプリの要求自体は `optionalFeatures` に残ります。
- **実トラッキング**: 頭と手の動きは固定（頭 y=1.6m・正面）。ハンドトラッキング、アンカー（MR試験のコース固定）、共有スペース、リセンターは確認できません。
- **マルチプレイ**: PeerJS はネットが必要なので、通信そのものは検証しません。
- **音声**: 試験員の音声・風音などは確認しません。
- **スクリーンショットは「その時の左目相当の1枚」** で、立体視の見え方・視野周辺の暗転（快適モード）などの細部までは保証しません。雲・LED点滅などで 0.1% 前後は常にゆらぎます。

- **決定性チェックの範囲**: 固定するのは XRフレームの時刻・乱数・入力だけ。window の rAF・`performance.now()`・タイマー・写真の読み込み順に依る処理は固定しない（MR の飛行では影響しないことを2回走らせて確認している）。ref に二重ループがあると、window 側の rAF は実時刻のままなので dt の計算が固定時計と混ざり、現在 vs ref の軌跡の差は「どれだけ違うか」の参考にしかならない。
- **二重ループの検出**は `window.__drone.renderer` と `sim.t` を使う（`?debug` が必要）。`renderer.render` を通らない描画（生の WebGL 呼び出し）は数えない。

## ファイル

- `run.mjs` … CLI・レポート生成
- `lib/scenarios.mjs` … シナリオ本体 / `lib/browser.mjs` … Chrome 起動・外部通信遮断 (コンテキスト単位の route・WebSocket は routeWebSocket・Service Worker は block) / `lib/server.mjs` … 静的サーバー
- `xr-inject.src.js` … iwer の注入・計測フック・乱数の固定・固定時計・二重ループの計数・XRフレームごとのフック (`__qaOnXrFrame` / `__qaAfterXrFrame`)（実行時に esbuild で `out/xr-inject.js` へ）
