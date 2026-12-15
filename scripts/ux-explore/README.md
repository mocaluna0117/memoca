# UX の探索（Playwright で実際に操作する）

E2E が覆っていない流れを、手元の Convex と手元のビルドに対して実際に操作し、
見たものと計測（入力の遅れ、画像貼り付けの長い処理）を JSON に残す。
`playwright test` ではなく node のスクリプト。

1. 手元の Convex を起動：`npx convex dev --env-file .env.e2e-local`
2. 手元向けにビルドして起動：
   `NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210 NEXT_PUBLIC_CONVEX_SITE_URL=http://127.0.0.1:3211 pnpm build && pnpm start`
3. `node scripts/ux-explore/run.mjs --device=desktop`（`pixel7` も）。
   `--only=typing-latency,paste-perf` で絞る。`--no-offscreen` でページ側の画像処理と比べる。
   結果は `scripts/ux-explore/findings-<device>-<時刻>.json` とスクリーンショット（`shots/`、git には入れない）。

計測のシナリオは CPU を 4 倍遅くして走る（`cpuSlow`）。数値は 3 回の中央値。

即席メモだけを測るとき：`UX_BASE=http://localhost:3100 node scripts/ux-explore/measure-quick.mjs`
（Pixel 7・CPU 4 倍遅く・3 回の中央値で、`/quick` が打てるようになるまでの時間と、1 文字ごとの遅れ）。
前後を比べるときは、前の版を別のフォルダ（git worktree）でビルドし、同じ 3100 番で順に起動して測る
（ログインは 3100 番の origin しか受け付けない）。
どこに時間を使っているかは `UX_BASE=http://localhost:3100 node scripts/ux-explore/profile-quick.mjs`
（開くとき・最初の 1 文字・200 文字・日本語の変換中の入力それぞれの CPU プロファイルを、関数とチャンクごとにまとめる。
打っている途中の長い処理があれば、その時間だけを切り出して出す）。

## ふつうのメモの内訳（どこに時間を使っているか、何が描き直されているか）

- `UX_BASE=http://localhost:3100 node scripts/ux-explore/profile-note.mjs --device=pixel7|desktop`
  短いメモと 300 行のメモに 200 文字打つとき、日本語の変換中の入力のときの CPU プロファイルを、関数とチャンクごとにまとめる。
  - `--only=short` / `--only=long` で絞る。
  - `--notes=300`：この端末にメモを 300 件足してから測る（アプリで作った 1 件の行を写したもの。サーバーには送らない）。一覧やサイドバーの読み直しの重さは、メモの数で大きく変わる。
  - `--renders`：打っているあいだに、どの部品が何回描き直されたか、そのうちどれが自分の state・context・store の変化で描き直しを始めたか（`部品#フック番号`）を出す。React DevTools と同じ仕組み（`__REACT_DEVTOOLS_GLOBAL_HOOK__`）。
  - `--save=<dir>`：プロファイルを JSON で残す。`node scripts/ux-explore/inclusive.mjs <file> --callers=関数名,…` で、部品ごとの（呼んだ先を含む）時間と、指定した関数の呼び出し元をたどれる。
- 部品や関数の名前を読めるようにするには、名前を縮めずにビルドする：
  `NEXT_PUBLIC_CONVEX_URL=http://127.0.0.1:3210 NEXT_PUBLIC_CONVEX_SITE_URL=http://127.0.0.1:3211 npx next build --no-mangling`
  （調べ終わったら、ふつうの `pnpm build` に戻してから E2E と前後比較をする）。
- 打つ文字は `keyboard.type`（日本語は文字を挿入するだけで keydown が出ない）。BlockNote の「⋮⋮」は keydown で隠れるので、keydown が出ない入力でも隠れるようにしてある（`side-menu-input.ts`）。


## 記法を実際に打つ・メモリを測る（2026-11-11）

- `UX_BASE=http://localhost:3100 node scripts/ux-explore/notations.mjs [--only=note,quick,todo] [--case=id,...]`
  - ふつうのメモ（ケースごとに新しいメモ）、即席メモ（ケースごとに新しいタブ）、Todo（末尾に項目を足しながら）に、記法を 1 つずつ打ちます。
  - ブロックの種類・文字・深さ・書式を記録します。
  - 日本語入力は、CDP の `Input.imeSetComposition` と `Input.insertText` で、変換して確定する流れを再現します。
  - 期待と違ったものは `shots/notation-*.png` に残し、結果は `notations-<時刻>.json` に出します。
- `UX_BASE=http://localhost:3100 node scripts/ux-explore/memory.mjs [--cycles=60] [--only=notes,quick,palette,pressure]`
  - 次の 3 つを繰り返し、10 回ごとに数えます。数える前に、使っていないメモリを片付けさせます。
    - メモの切り替え
    - 即席メモ（Todo とタブの切り替え、ベル、入力）
    - コマンドパレット
  - 数えるのは、JS のメモリ・画面の要素の数・見張り（イベントリスナー）の数・文書の数です。慣らし（10 回）のあとの 1 回あたりの増え方を出します。
  - そのあと、300 行のメモに 200 文字打ちます（CPU 4 倍遅く）。次の 3 つの状態で測ります。
    - ふつう
    - 「メモリが足りない」知らせを 0.5 秒ごとに送り続ける
    - JS のメモリを 160MB に絞る
  - 結果は `memory-<時刻>.json` に出します。
- 見張りが増えたときに、どこで付けられたかを探すには、CDP の `Runtime.queryObjects` で EventTarget の種類ごとに集め、`DOMDebugger.getEventListeners` の `scriptId` と行・列から、元のコードを引きます。
- 試しのスクリプトは `tmp-*.mjs` という名前にすると、git に入りません。


## 実際の利用者と同じ状態で測る・デザインを測る（2026-11-13）

- どのスクリプトでも使える切り替え（`lib.mjs`）：
  - `UX_GUIDE=1`：はじめの案内のカードを出したままにします（ふだんは `memoca:welcome-off` で出しません）。
  - `UX_LOOK=cute`（デザインの id）：設定の「デザイン」からそのデザインを選んでから始めます。
- `notations.mjs --engine=webkit`：Safari のエンジンで打ちます（日本語入力の再現はできないので、そのケースは飛ばします）。`--device=phone` はスマホの幅です。`--out=` で結果の置き場所を変えられます。
- `memory.mjs --only=looks,guide`：デザインの切り替えと、案内の開始・終了を繰り返して数えます。
- `UX_BASE=http://localhost:3100 node scripts/ux-explore/load-cost.mjs [--looks=stylish,cute,terminal] [--rounds=3]`
  - 300 行のメモを、キャッシュなしで開き直します（CPU 4 倍遅く）。開いてから 7 秒間の長い処理と、その内訳（スタイルの計算、レイアウト、スクリプト）、読み込んだフォントの数を出します。
- `UX_BASE=http://localhost:3100 node scripts/ux-explore/look-audit.mjs [--looks=cute,retro] [--shots=<dir>] [--pdf=<dir>]`
  - 1 つのメモに全部の種類の行を作り、デザインごとにライトとダークで、文字と背景のコントラスト比（WCAG）を測ります。基準（文字 4.5、大きな文字と印 3）に届かない組み合わせを出します。
  - `--pdf` を付けると、ダークのまま PDF に書き出して残します（白い紙に書き出されているかを目で確かめる用）。
- 計測は、ほかに何も動いていないときに行います。マシンの負荷（`sysctl -n vm.loadavg`）が高いと、手元の Convex が時間切れ（関数の上限 1 秒）になり、アカウント作成が 422 や 500 を返します。

## 1 つのフォルダにメモが多いとき

`UX_BASE=http://localhost:3100 node scripts/ux-explore/big-folder.mjs [--counts=500,2000,5000] [--modes=explorer,list] [--runs=3]`
Inbox にメモを足して（この端末だけ）、開くまで・フォルダを開き直すまで・下までのスクロール・横にその一覧がある状態での入力の遅れ・メモリと DOM の数を、CPU 4 倍遅くして測る。
`--only=memory` はメモリだけ（毎回 GC してから）。2026-11-15 の結果：`big-folder-2026-11-14T19-04-41-863Z.json`（メモリの欄は GC 前の値で当てにならない）。

## ほかのアプリが重いとき（Zoom など）の入力の遅れ

`UX_BASE=http://localhost:3100 node scripts/ux-explore/typing-under-load.mjs [--notes=150] [--rate=6]`
メモ 150 件で、ふつうのメモと即席メモに打ったときの 1 文字の遅れ（Chromium、CPU 6 倍遅く）。
`--engine=webkit --burn=8` は Mac 版と同じ WebKit で、CPU のコアを 8 つ埋める処理を裏で走らせて測る。
2026-11-15：Chromium 6 倍でメモ p95 33 ms・即席メモ 12 ms、WebKit はコアを全部埋めても遅れが増えなかった（CPU の取り合いだけでは遅れない）。

## アプリの中の移動・PDF の書き出し（2026-11-25）

- `UX_BASE=http://localhost:3100 node scripts/ux-explore/moves.mjs [--latency=400]`
  - サイドバーのアイコン（検索・ゴミ箱）、検索の結果からメモを開く、戻る・進む、のそれぞれで、画面が出るまでの時間と、そのあいだにサーバー（Next）へ出たリクエストを数えます。
  - `--latency=400` は、サーバーへのリクエストを 1 回 400 ms 待たせます（日本から Vercel の iad1 の関数まで、の代わり。Chromium だけ）。
  - 2026-11-25：移動のたびに `_rsc` のリクエストが 1 回出て、その返事を待っていた（本番は 1 回 0.4〜0.6 秒）。/app の下のページをひとつの route にまとめ、移動を URL の書き換えだけにしてから、どの移動もリクエスト 0 回・0.1 秒未満。
  - `--notes=300` でメモを足し、`--slow=4` で CPU を遅くします（Chromium だけ）。「list → another note」は、メモの画面の中で一覧から別のメモを開く時間（エディタの分だけ）。
- `UX_BASE=http://localhost:3100 node scripts/ux-explore/quick-moves.mjs [--latency=500] [--slow=4] [--rounds=3]`
  - スマホ（Pixel 7）で、下のバーから即席メモを開く時間（アドレスが変わるまでと、そこから打てるようになるまでに分けて）、即席メモの「戻る」とブラウザの戻るでメモに戻る時間、そのあいだにサーバーへ出たリクエストを数えます。
  - 2026-12-15（CPU 4 倍・サーバーまで 500 ms）：開くのに 602 ms（うち描く分 58 ms）、「戻る」に 827 ms かかり、どちらも `_rsc` のリクエストを 1 回待っていた。/app の route が即席メモもその場で描き（`src/components/shell/app-or-quick.tsx`）、移動をアドレスの書き換えだけにしてから、開くのに 94 ms・「戻る」に 78 ms、リクエスト 0 回。即席メモとして読み込んだとき（PC の別ウィンドウ、デスクトップ版、読み込み直し）は、これまでどおり即席メモ自身の route。
  - 2026-11-25（Chromium・CPU 4 倍・メモ 300 件）：検索からメモを開く 0.60 秒のうち、0.58 秒はエディタでメモを開く分（一覧から開いても同じ）。検索のあいだメモの画面を React の Activity で隠して残すと、表示し直すときに一覧の 300 行の effect をつなぎ直すため 1.22 秒にかえって遅くなった（交互に 3 回ずつ）。残しても縮むのは一覧を作り直す 0.03〜0.05 秒だけなので、残さない。
- `UX_BASE=http://localhost:3100 node scripts/ux-explore/pdf-export.mjs --engine=webkit --paras=240 --images=16 [--size=3000x2000] [--runs=2] [--keep=<dir>] [--burn=1] [--list]`
  - 文 `--paras` 段落と画像 `--images` 枚（大きさ `--size`）の長いメモを作り（画像はファイルとして貼れる Chromium で）、同じアカウントで指定のエンジンからログインして「PDF で書き出す」の時間を測ります。`webkit` が Mac のアプリと同じエンジンです。
  - `--keep` で PDF を残します。全ページを見るには `pdftoppm -r 16 -png <pdf> <名前>` で小さな画像にして並べます（画像が抜けていないか）。
  - `--burn=1` は書き出しのあいだ CPU を 8 コア分埋めます（ほかのアプリで忙しい Mac の代わり。画像の描き遅れが出やすい）。`--list` はメモの画像の位置と読み込み状態を出します。
  - 2026-11-25（WebKit）：238 段落・画像 16 枚・22 ページのメモで、ページごとにメモ全体を写し直していた版 96.4 秒 → 1 回だけ写して切り出す版 15.5 秒。WebKit が画像を描き遅れたまま「2 回続けて同じ絵」で終わり、画像が空白になったことが負荷の高いときに 1 度あった（画像の場所が一色のあいだは描き直すようにして、8 コアを埋めて 6 回書き出しても抜けなし）。


## メモを開く速さ（2026-11-25）

`UX_BASE=http://localhost:3100 node scripts/ux-explore/profile-open.mjs [--runs=3] [--notes=300] [--renders] [--save=<dir>] [--quiet]`

- 短いメモと 300 行のメモを作り、別のメモからサイドバーの行を押して開き、1 行目が描かれるまでの時間を測ります（CPU 4 倍遅く、交互に `--runs` 回、中央値）。
- 押すのも、描かれたかを見るのもページの中で行います。Playwright の locator で待つと、その見回り（`query`・`elementText`）がプロファイルの上位に出ていました。
- 測る前に、それぞれ一度開いておきます（作った直後のメモは、閉じるときに 1 行目が保存されて一覧の並びが動くため）。
- `--renders` は開くあいだに描き直された部品と、描き直しを始めたフック（`部品#フック番号`）を出します。`performance.mark` をコードに置くと、クリックからの時刻を `[open]` の行に出します。
- 2026-11-25：メモを開くたびに、一覧の 300 行すべてが dnd-kit のフック（useSortable・useDroppable・useDraggable）から描き直されていた（NoteRow×606）。WorkspaceDnd が `useSensor` に描くたび新しい設定を渡し、センサーと dnd-kit の文脈が作り直されていたため。設定を定数にして 0 回に。ほかに、メモの中身の読み込みをクリック（押し下げ）から始める（warmDoc）、読んでいた場所に戻す処理のレイアウト読みを次のフレームの前に 1 回に、閉じたままのダイアログを描かない。
- 新旧を交互に 3 回ずつ（メモ 300 件・CPU 4 倍）：短いメモ 0.57〜0.84 秒 → 0.32〜0.35 秒、300 行のメモ 0.62〜0.76 秒 → 0.43〜0.45 秒（負荷の低い回どうし）。
