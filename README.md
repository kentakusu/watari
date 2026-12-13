# 渡（watari）

人の操作の結果を AI へ渡し、AI の操作を人へ渡し返す、タスクトレイに常駐するアプリです。

**作り始めたところです。** 設計の案は [`docs/設計.md`](docs/設計.md) にあります。

## これは何か

- 専用のプロファイルで Chrome を起こし、人がログインしたまま使う窓を AI（Claude）と共有します。所属ごとに Chrome が 1 つ（ログインは所属で共有）、Claude のセッションごとに窓が 1 つです。
- 窓の画面（DOM）を見張り、変化をきっかけに「拡張」が動きます。拡張は窓を読む・クリックする・文字を入れることができ、結果を AI へ知らせます。
- 拡張は外で書いたコードを入れ込む仕組みです。サイトごとの動きは拡張に置き、本体はどのサイトにも固有の部分を持ちません。

## 形

```
タスクトレイ（electron/main.mjs）── 常駐を起こし、外から生死を見て、落ちたら起こし直す
 └─ 常駐（src/daemon.ts）── 127.0.0.1 の口（合言葉つき）
     ├─ 所属 A の Chrome（専用プロファイル・パイプで操る）── セッションごとの窓
     └─ 拡張（所属ごとの台帳）
Claude のセッション ── MCP（src/mcp.ts）── 常駐の口
```

- Chrome はデバッグのポートを開けず、パイプ（`--remote-debugging-pipe`）でつなぎます。同じ機械のほかのプロセスからは窓を操れません。
- 常駐の口は `127.0.0.1` だけで、合言葉（置き場の `token`）が無いと断ります。合言葉なしで通るのは生死の確認（`GET /health`）だけです。
- 常駐が落ちても、再起動しても、開いていた窓は次に起きたときに開き直します。人が閉じた窓・人が止めた所属の窓は開き直しません。
  - 起動のときに窓を開けなかったら（OS の起動直後に Chrome が立ち上がりきらずに閉じたときなど）、5 秒後・15 秒後にやり直します。それでも開けなければ、拡張の通知先に知らせ（通知先が無い所属は記録に `lost-not-notified`）、`status` の `restoreErrors` に「どの窓が・何回 試して・何で」開けなかったかを出します。開けなかった窓は控え（`windows.json`）から落とさないので、次の起動でもまた開きに行きます。あとから `open_window` で開けば `restoreErrors` から消えます（`restoreErrors` が空でなければ、その窓は今も開いていません）。記録には `window-restore-failed`（1 回ごと）・`window-restored`（やり直しで開けた）が残ります。
- **見せ方は所属ごとに 2 つ**です。`visible`（窓のある Chrome。最初のログインや、人が画面を見るとき）と `hidden`（画面の無い Chrome で裏で動かす。窓もタスクバーも出ない）。トレイの所属のメニュー（「窓を出す」「裏で動かす」）か、MCP の `set_display` で切り替えます。切り替えのたびにその所属の Chrome を起こし直します（数秒〜10 秒ほど見張りが止まる・開いていた窓と拡張は戻る・ログインはプロファイルに残る）。見せ方は `display.json` に残り、常駐を起こし直しても続きます。書いていない所属は `visible` から始まります。
- 画面の無い Chrome でも、サイトにはふつうの Chrome の名前（UA）で名乗ります。
- 拡張の入った窓が閉じられたら（Chrome ごと終わったときも）、黙らずにその所属の拡張の通知先（`notifyTo`）へ 1 行で知らせます。
- `config.json` の `keepOpen` に書いた窓（`所属/名前`）は、**閉じるボタンを押されても閉じずに、その所属を `hidden`（裏で動かす）に切り替えます**（すでに `hidden` なら最小化）。ページの「閉じるときの問い」（beforeunload）に渡が「離れない」と答える仕組みです。サイト自身の読み直しやリンクでの移動は止めません（ページ自身が移動を始めてから終わるまでの問いは通す）。Chrome は人がページを触っていないと問いを出さないので、読み込みのたびに渡が名札を 1 回押します。
- それでも閉じたとき（Chrome ごと終わったときを含む）は、2 秒後に**最小化で**開き直し、知らせます（見張りは最小化でも止まらない。最小化しないなら `keepOpenMinimized: false`）。10 分に 3 回を超えて閉じられたら、人が止めたいとみなして開き直すのをやめ、知らせます。本当に止めるときは、所属を止めるか拡張を外します。
- **育った窓の開き直し**: 長く開いたままのページ（チャットの画面など）は、描画プロセスのメモリが少しずつ育ちます。同じ URL を読み直しても小さくならず、窓を閉じて開き直すと小さくなります（ログインはプロファイルに残る）。`config.json` に `"recycle": { "aboveMB": 1500 }`（所属ごとなら `{ "所属": 1500, "*": 2000 }`）と書くと、常駐が `checkMinutes`（既定 10 分）ごとに所属の描画プロセスを測り、一番大きいものが `aboveMB` を超えたら、その窓を閉じて同じ URL・名札で開き直します。書かなければ開き直しません。
  - 人が触っている窓（名札の「今触ってる」）は開き直さず、見送った回として数えます。状態（`status` の所属の `recycle`）に、開き直した回（`recycled`）・見送った回（`skippedTouching`）・見送りが続いている始まり（`skippingSince`）・最後の開き直しの前後の大きさ（`last.beforeMB` / `last.afterMB`）を出します。記録には `window-recycle-skipped` / `window-recycled` が残ります。`skippingSince` が残り続けていたら、育ったまま開き直せていません。
  - 開き直した直後は、ページが描かれるまで巡回を待たせます（`holdPatrolSeconds`、既定 60 秒）。開き直しのために閉じた窓には、閉じられた知らせも keepOpen の開き直しも動きません。
  - どの描画プロセスがどの窓かは Chrome が教えないので、窓が 1 つならその窓、複数なら JS のヒープが一番大きい窓とみなします。開き直しても `aboveMB` を下回らなかったら（見当違いの窓だった・別のものが大きい）、繰り返さずに止め、状態に `ineffective` を出します。下回れば元に戻ります。
  - 大きさは Windows では作業セット（タスクマネージャーと同じ）、ほかでは RSS です。

## 使い方

Node 23.6 以上（TypeScript をそのまま動かします）と Google Chrome が要ります。

```
npm install
npm run tray -- --home=D:\watari     # タスクトレイを起こす（常駐も一緒に起きる）
```

Claude Code に MCP を足します（紡のセッションなら、セッション名は紡の環境変数から取ります）。

```
claude mcp add watari -- node <このリポジトリ>/src/mcp.ts --home D:\watari
# 紡の外なら: ... --session 所属/名前
```

MCP の道具: `open_window`・`window_info`・`read`・`click`・`type_text`・`press_key`・`screenshot`・`set_label`・`list_extensions`・`install_extension`・`remove_extension`・`search_captures`・`recent_log`・`ledger_unread`・`ledger_read`・`ledger_search`・`ledger_fires`・`send_message`・`outbox_list`・`collect`・`dom_outline`・`watari_status`。自分のセッションの窓しか操れません。

### 置き場（`--home`・既定は環境変数 `WATARI_HOME`、無ければ `~/.watari`）

C: が小さい機では D: を指してください。

| もの | 中身 |
|---|---|
| `config.json` | `port`（既定 7960）・`notify`（通知のコマンド）・`missingGraceMs`・`headless` |
| `token` | 常駐の口の合言葉（無ければ作る） |
| `extensions.json` | 所属ごとの拡張の台帳（誰が・いつ入れたか） |
| `windows.json` | 開いている窓（開き直すため） |
| `daemon.json` | 動いている常駐の名乗り（pid・口・最後の生存の印） |
| `profiles/<所属>/` | 所属ごとの Chrome のプロファイル（ログインが残る） |
| `log/<所属>.jsonl` | 記録（見張りの変化・操作・通知・失敗） |

`notify` は通知のコマンドです。本文を標準入力で渡します。`{session}`（`<所属>/<名前>`）・`{affiliation}`・`{name}` が置き換わります。紡なら `["tsumugi","届ける","{name}"]`。無ければ常駐の標準出力（`log/daemon.out`）に出します。所属ごとに届け先が違うなら表で書きます（`"*"` はそのほか全部）。

```json
{
  "notify": {
    "team-b": ["tsumugi", "届ける", "{name}"],
    "team-a": ["wsl.exe", "-d", "Ubuntu", "-e", "bash", "-lc", "exec tsumugi 届ける \"$0\"", "{name}"]
  }
}
```

### WSL のセッションから使う

常駐は Windows で 1 つだけ動かし、WSL の Claude からは WSL の中の Node で MCP を動かします（`networkingMode=Mirrored` なら `127.0.0.1` で常駐に届きます）。

```
claude mcp add watari --scope user -- node /mnt/d/watari/app/src/mcp.ts --home /mnt/d/watari
```

- 拡張は `/mnt/<ドライブ>/` の下に置きます（MCP が Windows の道のりに直して常駐へ渡します）。WSL の中だけにある場所は断ります。
- WSL の 紡 へ通知するときは `wsl.exe -e`（`--` ではなく）を使います。`--` だと既定のシェルを一度通り、`"$0"` などが先に展開されて名前が化けます（実測: `/usr/bin/zsh` になった）。

## 拡張の書き方

[`examples/badge-watch/index.ts`](examples/badge-watch/index.ts) が例です。拡張は `name`・`sites`（触れてよいサイト）・`watch`（見張るセレクタ）・`onChange`（値が変わったときの動き）を持ちます。通信だけを読む拡張は `watch` と `onChange` を省けます（`watch` を書くなら `onChange` が要ります）。`onChange` には窓を操る道具（`read`・`click`・`type`・`press`・`notify`）が渡ります。

- 入れるのは MCP の `install_extension`（絶対パス）。同じ所属の開いている窓すべてに、ページを読み直さずに効きます。形が違う拡張は入れずに断ります。入れ直すと、拡張が import している自分のファイル（`./parse.ts` など。`node_modules` の外）も読み直します。常駐の起こし直しは要りません。
- 見張りはページのスクリプトから見えない別世界で動きます。
- 宣言していないサイトでは、その拡張は呼ばれません。
- 見張っている要素がしばらく見つからないままなら、黙らずに「見つかりません」と通知します。
- 人が窓の名札の「今触ってる」を押している間、`click`・`type`・`press` は待ちます（拡張も MCP も）。
- 読む道具: `read`（最初の 1 つ）・`readAll`（全部）・`attrAll`（属性）・`waitFor`（出てくるまで待つ）。
- 見えている分しか描かない一覧は `scrollUntil(探す要素, { within: 一覧の中の要素 })` で、探す要素が出るまで下へたどれます（末尾では続きの読み込みを待つ・人の「今触ってる」の間は待つ）。`scrollToTop(within)` で先頭に戻せます。MCP は `scroll_until`。
- `notifyTo`（`所属/名前`）を書くと、通知を窓のセッションとは別のセッションへ送ります。
- `report({ gaps, note })` で「取りこぼしたかもしれない数」を報告できます。状態（`watari_status`）に出ます。

### 通信の記録

拡張が `capture` に URL の glob を書くと、その窓に届いた HTTP の応答と WebSocket のメッセージ（受けた・送ったの向きつき）を、本文ごと `captures/<所属>/<日付>.jsonl` に残し、`onCapture` に渡します。Claude からは MCP の `search_captures` で探せます。

```ts
capture: [{ name: 'messages', url: 'https://example.com/api/messages*' }, { name: 'live', url: 'wss://example.com/*', kinds: ['ws'] }],
async onCapture(c, w) { /* c.body を読み解いて w.notify(...) */ },
```

- **要求の見出し（Cookie・Authorization など）は記録しません。** 残すのは URL・方法・状態・本文だけです。
- 窓の通信を止めたり書き換えたりはしません（止めすぎると、画面が「切れた」とみなして取り直しを増やすことがあります）。
- `capture` を書いた拡張が 1 つも無い所属では、通信を見ません。
- 本文は 1 件 1MB で切ります（切ったら元の長さを `truncatedFrom` に残します）。本文が取れなかったら、黙らず `bodyError` に理由を残します。

- 窓そのものの通信に加え、**共有ワーカー・サービスワーカーの通信**も同じ規則で取ります（記録の `source` が `page` / `shared_worker` / `service_worker`、ワーカーなら `workerUrl`）。ワーカーは起きる前に止めてもらい、記録を有効にしてから動かします（あとからつなぐと最初の接続を取り逃がすため）。ワーカーは窓をまたいで共有されるので、その拡張の `sites` に当たる窓の `onCapture` に渡します。
- バイナリ（WebSocket のバイナリのフレーム・HTTP のバイナリの応答）は、既定では長さだけ（`[binary N base64]`）を残します。規則に `binary: 'base64'` と書くと、中身を base64 のまま `body` に残します（記録の `encoding` が `'base64'`）。1MB を超えるものは、途中で切ると読めなくなるので残しません。
- WebSocket の上の MQTT は `w.decode.mqtt(c.body, { join: c.connection })` で開けます。1 つのフレームの中の複数のパケットを順に開き、PUBLISH は `topic` と中身（`payload`（base64）・読めれば `payloadText`・JSON なら `payloadJson`）を返します。版 5 は `version: 5`。
  - `join` に記録の `connection`（接続の id）を渡すと、前のフレームで切れた残りとつなぎ直します（渡さなければ、切れたものは `truncated: true`）。
  - どんな入力でも投げません。中の長さが合わない（フレームがパケットの途中から始まっている等）ときは `malformed` に理由を入れて、そこで止めます。
- 残す日数は `config.json` の `captureRetentionDays`（今日を 1 日目と数える）。**書かなければ期限なし**です。数を書くと全部の所属に、`{ "team-a": 30, "*": 7 }` のように書くと所属ごとに効きます（書いていない所属は `"*"`、それも無ければ期限なし）。書き換えると、常駐を起こし直さなくても 1 時間以内に効きます。

### 拡張の状態

`w.state.get(key)` / `w.state.set(key, value)` / `w.state.delete(key)` で、小さな状態（例: どの番号まで知らせたか）を残せます。所属と拡張ごとに `state/<所属>/<拡張>.json` に置かれ、常駐の再起動をまたいで残ります。1MB を超える書き込みは断ります（本文や記録の置き場にしないため）。

`w.config()` で、この所属の設定（`triggers`・`identity`・`outbox`）の写しを読めます。拡張に同じ値（自分の 1:1 の部屋など）を二重に書かないためです。読むたびに今の設定が返り、書き換えても本体の設定は変わりません。

### 発言の台帳と、起こす条件

チャット・メール・通知のような「発言」を、拡張が読み解いて `w.ledger.put([...])` で渡すと、渡が所属ごとの台帳（`ledger/<所属>.db`・SQLite）に残します。

```ts
w.ledger.put([{
  stream: 'room-123', id: 'msg-456', seq: 456,          // 部屋・発言の id・通し番号（あれば抜けを数える）
  streamKind: 'group', streamName: '営業の部屋',          // direct / group / self / bot / other
  author: 'u-1', authorKind: 'human', authorName: '田中',
  at: '2026-11-23T08:00:00Z', text: '本文',
  to: ['u-me'], toAll: false, toMe: true,                // 誰宛てか（「自分宛て」は拡張が判断して入れる）
  replyTo: { id: 'msg-400', author: 'u-me' }, replyToMe: true,
  mine: false, recalled: false, meta: { /* 拡張が残したいもの */ },
}]);
w.ledger.setOwnerRead('room-123', 455);                  // 持ち主がどこまで読んだか
```

- **書き手の見分けは設定で**します。拡張は書き手の id・名前・人か Bot か（`authorKind`）を素直に入れるだけにし、`config.json` の `identity`（所属ごと）で直します:
  - `ownAuthors`（id）に当たる書き手は、持ち主の側（`mine: true`）
  - 自分の 1:1（起こす条件の `selfStreams`）に出てきた Bot は、持ち主の側として覚える（台帳に残る。`learnOwnBotsFromSelfStreams: false` で切れる）
  - `proxyAuthorNames`（名前の一部）に当たる Bot は、人と同じに扱う（ほかの人の代理の Bot のため。持ち主の側の Bot には当たらない）
- 同じ発言（`stream` と `id` の組）は 1 回だけ残します。中身が変わったら（取り消し・編集）更新として返します。
- 消したあとに同じ発言を取り直しても、新しいものとは扱いません。
- `seq` があれば、部屋ごとに番号の抜けを数えて状態に出します。
- 全文検索は日本語の部分一致です（3 文字以上は trigram、2 文字以下も探せます）。
- 最初の一括取り込みは `put(items, { initial: true })` にします（起こしません）。

**起こす条件**は `config.json` の `triggers` に、所属ごとに書きます。当たった発言があれば、本文を含まない 1 行（`trigger id=… rules=… kind=… count=… stream=…`）を `notifyTo` へ知らせます。本文は MCP の `ledger_read` で引きます。

```json
{
  "triggers": {
    "所属": {
      "notifyTo": "所属/統括のセッション名",
      "maxAgeMinutes": 60, "quietSeconds": 20, "maxWaitSeconds": 120, "hourlyLimit": 30,
      "selfStreams": ["持ち主が Claude に話しかける部屋"],
      "namedStreams": ["持ち主が先に読んでいても起こす部屋"],
      "rules": [
        { "name": "toMe", "toMe": true },
        { "name": "reply", "replyToMe": true },
        { "name": "direct", "streamKinds": ["direct"] },
        { "name": "urgent", "keywords": ["至急", "緊急"] }
      ]
    }
  }
}
```

- 起こさないもの: 有効にした時刻（`enabledAt`。書かなければ、この所属で起こす条件を初めて使った時刻。台帳に残るので、常駐を起こし直しても動かない）より前・`maxAgeMinutes` より古い・最初の一括取り込み（拡張が `initial` を付けたもの。付けなくても、この所属で台帳に初めて入る発言はそうみなす）・取り消し・自分の発言（`selfStreams` は別）・持ち主が先に読んだ発言（`namedStreams` と `selfStreams` は別）・所属全体の `authorKinds`（例: `["human"]`）に入っていない書き手の種類（`selfStreams` と `namedStreams` にも効く。書き手の種類が分からない発言は通す。規則に `authorKinds` を書いたら、その規則では規則の指定を使う——例: 全体は `["human"]` のまま、メンションの規則だけ `["human","bot"]` にして、ほかの人の Bot のメンションでも起こす。ただし持ち主の側の発言〔`mine`〕には、いつも全体の指定を当てる）。
- 条件には、ほかに `authorKinds`（書き手の種類）と `spokeRecentlyHours`（持ち主がその部屋でこの時間内に発言していれば当たる＝会話の続き）を書けます。
- `selfStreams` は静けさを待たずに出します（`selfQuietSeconds`・既定 0）。
- `linePrefix` / `lineSuffix` で、知らせの 1 行の頭と尾に固定の文を付けられます（どこから来た知らせか・受け取った人が何をする行かを決めるため）。改行は空白にして 1 行を保ちます。発言の本文は入りません。
- 1 つの条件の中は「全部に当たる」、条件どうしは「どれかに当たる」です。配列の中は「どれか 1 つ」です。書き手（`authors`）は id か名前の部分一致です。
- 同じ部屋の続けての発言は、`quietSeconds` 静かになるまで（最長 `maxWaitSeconds`）待って 1 回にまとめます。
- 1 時間に `hourlyLimit` を超えた分は「まとめ」1 件に畳みます（`selfStreams` は上限の外）。
- 設定を書き換えると、常駐を起こし直さなくても次の発言から効きます。台帳を残す日数は `ledgerRetentionDays`（書き方は `captureRetentionDays` と同じ・既定は期限なし）。

MCP: `ledger_unread`（AI がまだ読んでいない発言・`for_me_only` で宛てだけ）・`ledger_read`（前の流れと返信先と一緒に読み、読んだ印を付ける。流れに抜けがあれば `contextGap`。`trigger_id` を渡すと、その知らせに入った発言をまとめて読む）・`ledger_list`（ある部屋の発言を時刻の順にページでめくる。写しや見返し用で、読んだ印は付けない）・`ledger_search`（全文）・`ledger_fires`（最近の知らせと、届かなかった数・AI がまだ読んでいない知らせの数と最古の時刻）。

### 外から台帳に入れる（窓を通さない入れ手）

公式の API で読めるもの（メールなど）は、窓や拡張を通さずに、スクリプトから同じ台帳に入れられます。台帳に入れば、起こす条件・未読・本文を読む口・全文検索・保持・書き手の見分けが、窓から入れたものと同じに効きます。

```bash
node src/put.ts --affiliation <所属> --source <入れ手の名前> [--initial] [--home <置き場>] < items.json
```

- 標準入力は、発言の配列（拡張の `w.ledger.put` と同じ形）か `{ "items": [...] }`。決まりも返り値も `w.ledger.put` と同じです（同じ発言は 1 回だけ・形の違うものは 1 件も入れずに断る）。標準出力には件数と、入った発言の `stream`・`id` だけを出します（本文は出さない）。失敗したら標準エラーに理由を出して 1 で終わります。常駐の口は `ledger.put`（`affiliation`・`source`・`items`・`initial`）。MCP には付けていません。
- **入れ手（`source`）の名前は必須**です。記録の `by` に `source:<名前>` で残り、状態（`watari_status`）の所属の `ledger.sources` に、入れ手ごとの「最後に見に行った時刻（`lastCallAt`）・最後に新しく入った時刻・入れた数・失敗の数と最後の失敗」が出ます。
- **新着が 0 件でも呼んでください。**呼んだこと自体が「見に行った時刻」として残ります。`config.json` の `sources.<所属>.<入れ手>.staleSeconds` を書くと、その秒数を過ぎても呼ばれなければ `stale: true` になります（「新着なし」と「入れ手が止まっている」を分けるため）。
- 外から入れる発言の `stream` には、入れ手ごとの接頭辞を付けてください（例: `mail:<スレッド>`）。窓の拡張が入れる部屋の名前と重ならないようにするためです。
- 起こす条件と送る口の突き合わせを同じに通すので、**所属が動いているとき（その所属の Chrome が起きているとき）だけ**受けます。

### 巡回（部屋を開きに行く）

一覧の部屋を押して開かないと、サイトが中身を取りに行かないことがあります。拡張は**一覧の形を宣言し、部屋ごとの最新の番号を報告するだけ**にして、どの部屋を・いつ・どれくらいの間で開くかは本体が受け持ちます。

```js
patrol: {
  rows: '#list .row',        // 一覧の行
  key: '@data-id',           // 行の中の部屋の鍵（'@属性' / 'セレクタ@属性' / 'セレクタ'）。台帳の stream と同じ値にする
  selected: '.selected',     // 開いている印（行そのものか、行の中）
  unread: '.unread',         // 未読の印
  home: 'home',              // 巡回の最後に開いておく部屋
  // 省略できるもの: settleMs（開いてから台帳が追いつくまで待つ・既定 8 秒）・retry・ignoreOwnerReadMs・nudge
},
```

- 報告は `w.ledger.setLatest(stream, seq)`（サイトが言う、その部屋の最新の番号）。台帳の最大の番号がそれより小さい部屋が候補です。
- 開くのは、候補のうち**一覧で未読の印がある部屋**と、**大事な部屋**（起こす条件の `selfStreams`・`namedStreams`）。未読の印が無い部屋（持ち主がよそで読んだなど）は開かず、30 秒見送ります。
- すでに開いている部屋は、よその行を開いてから戻します。一覧に描かれていない行は、一覧をたどって探し、無ければ黙らずに数えます（状態の `patrol.notRendered`）。たどる間も 1 段ごとに窓の列を空けるので、拡張は通信を受け取り続けます。続けて見つからない部屋は、一覧に無いのかもしれないので、間を倍々に広げ（6 時間まで）、状態の `patrol.missingFromList` に出します（拡張か人が確かめる宿題）。見つかれば元に戻ります。
- 開いたら、台帳が最新の番号に追いつくまで待ちます。追いつかなければ失敗として間を空けます（大事な部屋は 20 秒ごとに 3 回まで、そのあと・ほかの部屋は 10 分）。
- 巡回で開いた直後（既定 90 秒）に拡張が報告した `setOwnerRead` は、サイトが勝手に付けた既読とみなして受け取りません（`owner-read-ignored` が記録に残ります）。
- **突く**: `w.nudge(stream)` で、未読の印が無くてもその部屋を開き直させます（画面に取り直させるため）。同じ部屋は 1 分に 1 回まで、巡回で開いた直後 15 秒は跳ね返りとして断ります。
- 巡回は、その拡張が `setLatest` を呼んだ窓で回ります。ほかの操作（拡張の処理・送る口）とは同じ列で順に動き、台帳が追いつくのを待つ間は列を空けます。人が「今触ってる」の間は待ちます。
- 状態（`watari_status`）の窓ごとの `patrol` に、開いた数・追いついた数・失敗・描かれていなかった数・無視した既読・間を空けている部屋が出ます。

### 送る口（関所つき）

Claude が MCP の `send_message`（部屋と本文）で預けると、拡張の `onSend` が画面でその本文をそのまま送り、本体が台帳で確かめます。

```ts
async onSend(req, w) {            // req = { id, stream, text }
  // req.text を変えずに、画面で req.stream の部屋に送る。送れなければ投げる
  // 送ったあと、画面や通信に出た自分の発言を w.ledger.put で台帳に入れる（mine: true）
},
```

```json
{ "outbox": { "所属": { "allowedStreams": ["持ち主と Claude の 1:1"], "allowedStreamKinds": ["direct"], "confirmSeconds": 60, "repeatGuardMinutes": 10 } } }
```

- 設定（`outbox`）で許した部屋（`allowedStreams`）か、部屋の種類（`allowedStreamKinds`・台帳の `streamKind`）にしか送りません。設定が無ければ送る口は閉じています。
- 1 つの預けは 1 回しか送りません。同じ部屋に同じ本文を `repeatGuardMinutes` 以内に預かっていれば断ります（「確かめられない」のあとに送り直して二重に届くのを防ぐ。本当に送り直すなら `allow_repeat`）。
- 結果は 3 つです: `confirmed`（台帳に自分の発言として本文が完全一致で入った）／`unconfirmed`（`confirmSeconds` 待っても入らなかった＝送れていても確かめられていない。あとで入れば `confirmed` に変わる）／`failed`（`onSend` が投げた）。
- `onSend` が動いている間は、同じ窓の拡張のほかの操作は待ちます（部屋を切り替えて書きかけが消えないように）。人が「今触ってる」を押している間は、`onSend` の中の `click`・`type` も待ちます。
- 預けと結果は台帳（`ledger/<所属>.db`）と記録に残ります。MCP の `outbox_list` で最近の預けと状態の数が見られます。

`onSend` の中で、書いて送る決まった手順は `w.compose(text, spec)` に任せられます。サイトの読み方（送るキーを画面の案内から読むなど）は拡張に残し、決まったものだけを渡します。

```js
await w.compose(req.text, {
  editor: '#editor',                          // 入力欄（textarea・input・contenteditable）
  newline: { key: 'Enter', modifiers: 8 },    // 行の間に押すキー（既定 Shift+Enter）
  send: { key: 'Enter' },                     // 送り方（キー）。ボタンなら { click: 'セレクタ' }
});
```

- 入力欄に書きかけがあれば、送らずに投げます（人が書いている途中かもしれないため。書きかけは消しません）。
- 行ごとに入れ、入力欄の文が送る文と同じか確かめます（空白のまとまりは 1 つとして比べる）。違えば入力欄を空に戻し、送らずに投げます。
- 送ったあと、入力欄が空になるのを待ちます（既定 5 秒）。空にならなければ「送れたか分からない」として入力欄を空に戻して投げます。
- 送れたかどうかの最後の確かめ（台帳に自分の発言として入るか）は、送る口が別に行います。記録には `compose`／`compose-failed`（文字数だけ。本文は残さない）が残ります。

### 見えているかを確かめる

- 窓ごとに「最後に画面か通信が動いた時刻」を持ち、`staleMs`（既定 15 分）を超えたら状態に `stale: true` と出します。`0 件` が「見たが無かった」なのか「見えていない（ログイン切れ・止まった画面）」なのかを区別するためです。
- 失敗（拡張の失敗・通知の失敗・記録の書き込みの失敗）は記録に残り、MCP の `recent_log` で読めます。
- ページが読み込めず Chrome のエラーの画面になったら（起動直後でネットワークがまだ無いときなど）、間を広げながら（5 秒・15 秒・30 秒・1 分・2 分・そのあと 5 分ごと）元の URL を読み直します。読み込めていない間は、状態の窓に `loadFailed`（いつから・どの URL・何回 読み直したか）が出ます。窓の URL（開き直すときの行き先）は、読み込めた http(s) のページだけで覚えるので、エラーの画面を覚えて開き直すことはありません。記録には `page-load-failed`・`page-load-retry`・`page-load-recovered` が残ります。

## 置き場に残るものと、読める人

渡は、窓で見えたものを手元に残します。拡張によっては**他人の発言の本文がそのまま入ります**。

| 残るもの | 場所 | 形 | いつまで |
|---|---|---|---|
| 通信の記録（本文つき） | `captures/<所属>/<日付>.jsonl` | 平文 | `captureRetentionDays`（既定は期限なし） |
| 記録（見張りの値・操作・**通知の本文**・失敗） | `log/<所属>.jsonl` | 平文 | 期限なし（消す仕組みは無い） |
| 拡張の状態 | `state/<所属>/<拡張>.json` | 平文 | 拡張が消すまで |
| 発言の台帳（本文つき）と、出した知らせ | `ledger/<所属>.db` | SQLite（平文） | `ledgerRetentionDays`（既定は期限なし）。見たことのある発言の組（本文なし）は消さずに残す |
| ログイン（Cookie など） | `profiles/<所属>/` | Chrome のプロファイル | 消すまで |
| 合言葉 | `token` | 平文 | 消すまで |

**読める人**

- 常駐は起動のたびに、置き場を**いまの OS ユーザー・SYSTEM・Administrators だけ**に絞ります（Windows では親フォルダーの権限を継がないようにする。それ以外では `chmod 700`）。絞れなかったときは常駐は止まらず、`watari_status` の `homeAccess` に理由が出ます。
- 言い換えると、**同じ OS ユーザーで動くプロセスなら、どれでも全部を読めます**。WSL も、同じ Windows ユーザーとして `/mnt/<ドライブ>/` から読めます。
- MCP や常駐の口は、合言葉（`token`）を読めれば誰でもつながれます。合言葉は置き場の中にあるので、上と同じ範囲です。口は `127.0.0.1` だけで待ちます。
- 暗号化はしていません。PC そのものを守る（ディスクの暗号化・画面のロック）ことが前提です。

## 試験

```
npm test       # 本物の Chrome（headless）で、見張り → 拡張 → 操作 → 通知、常駐と MCP、窓の開き直しを通す
npm run check  # 型の検査
```

## 前提

作者が自分で使うためのものです。**堅牢さも商用利用も考えていません。** 他の方が使われるなら「緩い前提」でお願いします。

拡張でどのサイトをどう扱うかは、使う人の責任です。サイトの利用規約（自動での操作・データ収集の扱い）を確かめてから使ってください。

## ライセンス

0BSD（[`LICENSE`](LICENSE)）。
