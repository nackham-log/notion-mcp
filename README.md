# notion-mcp

Gemini から Notion を読み書きできる、Cloudflare Workers で動く自作 MCP サーバー。

Gemini のカスタムアプリ（MCP）に URL を 1 つ登録するだけで、「Notion の議事録を探して要約して」「このデータベースにタスクを 1 行足して」といった頼み方ができるようになります。Cloudflare Workers の無料プランで動きます。

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/nackham-log/notion-mcp)

```
Gemini ⇄ (合言葉入りの URL) ⇄ notion-mcp (Cloudflare Workers) ⇄ (インテグレーションのトークン) ⇄ Notion API
```

> **注意：Gemini のカスタムアプリ（MCP）は、公式には米国向けの機能です。** Google のヘルプでは、18 歳以上・米国在住・英語・個人の Google アカウント（仕事用・学校用は不可）・Gemini アプリのアクティビティがオン、が条件とされています（[Gemini アプリのヘルプ](https://support.google.com/gemini/answer/17209137)）。日本から使えるかどうか、今後どう変わるかは保証できません。
>
> Claude から Notion を使うだけなら、Notion 公式のコネクタで十分です。このサーバーは Claude のカスタムコネクタにも登録できるので、手順を補足として載せています。

## できること（ツール一覧）

| ツール | 種類 | 内容 |
|---|---|---|
| `notion_search` | 読み取り | タイトルでページ・データソース（データベースの表）を検索 |
| `notion_get_page` | 読み取り | ページのプロパティと本文（Markdown）を取得。長い本文は区切って返す |
| `notion_get_blocks` | 読み取り | 子ブロックを 1 階層ずつ取得（Markdown で足りないとき用） |
| `notion_get_database` | 読み取り | データベースのデータソースと、列の名前・型・選択肢 |
| `notion_query_database` | 読み取り | データソースの行をフィルタ・並べ替えして取得 |
| `notion_get_comments` | 読み取り | ページ（またはブロック）の未解決のコメントを、スレッドごとに取得 |
| `notion_create_page` | 書き込み | ページを作成（親ページの子、またはデータベースの行）。本文は Markdown |
| `notion_update_page` | 書き込み | タイトル・プロパティの更新、ゴミ箱への移動・復元 |
| `notion_append_content` | 書き込み | 本文の末尾に Markdown を追記 |
| `notion_update_content` | 書き込み | 本文の一部を検索して置き換える（`old_str` → `new_str`。`new_str` を空にするとその部分を消す） |
| `notion_add_comment` | 書き込み | ページに新しいコメントを付ける、または既存のスレッドに返信する |

安全のための決まり：

- 書き込み系のツールには `readOnlyHint: false`（ゴミ箱へ移動できる `notion_update_page` と本文を書き直す `notion_update_content` は `destructiveHint: true`）を付け、説明文にも「実行前にユーザーへ確認すること」と書いてあります。
- 本文の全置換と完全削除のツールはありません。本文の一部の書き直しはできますが、子ページ・データベースを消す変更は断ります（`allow_deleting_content` は常に `false`）。コメントも追加・返信だけです。消すのはゴミ箱への移動まで（Notion のゴミ箱から戻せます）。
- Notion で見えるのは、インテグレーションに「接続」したページとその配下だけです。
- URL のパスが `/mcp/<合言葉>` と一致しないリクエストには 404 を返します。合言葉が未設定・16 文字未満のときも 404 です。
- ログ（Workers Logs）に出すのは、投稿者名・ツール名・対象 ID・時刻・結果だけです。トークン・合言葉・ページの本文は出しません。

## 使い方

### 1. Notion で内部インテグレーションを作る

1. [Notion のインテグレーション管理](https://www.notion.so/profile/integrations)を開き、新しいインテグレーションを作ります。画面によっては「開発者向けの接続」→「新規コネクト」という表記です。種類は **内部** を選びます（ワークスペースのオーナー権限が必要）。名前は例えば「Notion MCP」。
2. 「機能」で、使う分だけ有効にします。
   - 読むだけなら「コンテンツを読み取る」だけ。
   - 書き込みも使うなら「コンテンツを更新」「コンテンツを挿入」も。
   - コメントのツールを使うなら「コメントを読み取る」「コメントを挿入」も。
   - ユーザー情報は「メールアドレスなしでユーザー情報を読み取る」で足ります（担当者の名前を表示するため）。
3. 「内部インテグレーションシークレット」（`ntn_` で始まる文字列）を控えます。これが `NOTION_TOKEN` です。

### 2. 使いたいページにインテグレーションを接続する

Notion で、Gemini から使いたいページ（親ページ）やデータベースを開き、右上の「…」→「接続」から、1 で作ったインテグレーションを追加します。配下のページも対象になります。

最初はテスト用のページだけに接続しておくと安心です。接続画面で「✕ コメントできません」と出る場合は、1 の「機能」でコメントの項目が有効になっていません（有効にしたあと、接続を外して付け直すと反映されます）。

### 3. 合言葉を作る

接続 URL に入れる合言葉（`PROXY_SECRET`）を作ります。16 文字以上の、推測されにくいランダムな文字列にしてください。次のどちらかで作れます。

```sh
openssl rand -hex 32
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**接続 URL を知っている人はだれでも、接続したページを読み書きできます。** URL と合言葉は人に見せないでください。

### 4. 「Deploy to Cloudflare」ボタンでデプロイする

1. 上の **Deploy to Cloudflare** ボタンを押し、Cloudflare にログインします（アカウントがなければ無料で作れます）。
2. GitHub（または GitLab）アカウントを連携します。このリポジトリが **あなたのアカウントに複製され**、そこから自動でデプロイされます。
3. 設定画面で次を入れます。
   - Worker 名（既定は `notion-mcp`。変えてもかまいません）
   - `PROXY_SECRET`：3 で作った合言葉
   - `NOTION_TOKEN`：1 で控えたトークン
   - `AUTHOR_PROPERTY`：投稿者名を入れる列の名前（既定の「更新者」のままでよい）
4. 「作成してデプロイ」を押します。KV やデータベースなどの追加のリソースは使わないので、作られるのは Worker だけです。
5. 終わると `https://<Worker 名>.<アカウントのサブドメイン>.workers.dev` が表示されます。**接続 URL はその後ろに `/mcp/<合言葉>` を付けたもの**です。

   ```
   https://notion-mcp.<アカウントのサブドメイン>.workers.dev/mcp/<合言葉>
   ```

ブラウザで接続 URL を開くと「Method Not Allowed」と出れば、Worker は動いています（MCP は POST だけを受け付けるため）。「Not found」なら合言葉が違うか、シークレットが入っていません。

### 5. Gemini に登録する

1. パソコンのブラウザで [gemini.google.com](https://gemini.google.com) を開き、設定 →「Connected Apps（接続済みアプリ）」を開きます。
2. 「Custom apps」の「Add a custom app」を押し、4 の接続 URL を入れて「Next」を押します。合言葉が URL に入っているので、認証の設定は要りません。
3. 画面の案内に沿って追加します。登録はウェブ版でだけできますが、登録後はスマホの Gemini アプリからも使えます。
4. 使うときは、プロンプトで `@` を入力してこのアプリを選びます。

例：「@notion-mcp 『議事録』で検索して、いちばん新しいページを要約して」

### 6. （補足）Claude に登録する

Claude の設定の「コネクタ」→「カスタムコネクタを追加」で、同じ接続 URL を入れます。OAuth の項目は空のままでかまいません。ただし Claude には Notion 公式のコネクタがあるので、通常はそちらで足ります。

## だれが書いたかの残し方

Notion 上のページの作成者・更新者・コメントの投稿者は、すべてインテグレーション（例：「Notion MCP」）になります。Notion の「更新履歴」に本人の名前を出す方法は API にはありません（各メンバーが自分の Notion アカウントで接続する OAuth 方式なら出せますが、このサーバーは対応していません）。

そこで、書き込み系のツールは投稿者名（引数 `author`）を受け取り、次のように残します。

| 操作 | 残し方 |
|---|---|
| コメント（`notion_add_comment`） | コメント本文の末尾に「— 投稿者名」の署名 |
| データベースの行の作成・更新・本文の追記と書き直し | 「更新者」の列があれば、そこに投稿者名を入れる |
| 通常のページの作成・本文の追記と書き直し | 本文には何も足さない（Workers のログにだけ残る） |
| すべての書き込み | Workers のログに投稿者名・ツール名・対象 ID・時刻 |

```
（コメントの例）
ビールも欲しい

— nackham Log
```

### 「更新者」の列を使う

1. 名前を残したいデータベースに、**テキスト** か **セレクト** の列を「更新者」という名前で足します（ユーザー型の列には入れられません）。
2. それだけで、Gemini から行を作成・更新・本文の追記と書き直しをしたときに、その列に投稿者名が入ります。手で別の値を指定したときは、その値が優先されます。
3. 列の名前を変えたいときは、ダッシュボードの「変数とシークレット」で `AUTHOR_PROPERTY` を変えます（`wrangler.jsonc` の `vars` でも可）。空にすると、この機能は止まります。

### 注意

- 投稿者名は Gemini（や Claude）が渡します。名前が分からないときはユーザーに尋ねるよう、ツールの説明に書いてあります。会話の最初に「私は nackham Log です」のように伝えておくと確実です。
- **名前は使う人（AI）の申告なので、なりすましは防げません。** 別の名前を名乗れば、その名前で残ります。信頼できるメンバーだけで使う前提の仕組みです。
- Workers のログを見られるのは Cloudflare にログインできる人（管理者）だけで、無料プランでは保存期間が数日と短めです。何かあったときに管理者が調べるための記録と考えてください。

## 運用

- **合言葉・トークンを変える**：Cloudflare ダッシュボードの Workers & Pages →（Worker 名）→ 設定 →「変数とシークレット」で値を差し替えます（すぐに切り替わります）。合言葉を変えたら、Gemini・Claude の接続 URL も直します。
- **コードを更新する**：ボタンで複製されたあなたのリポジトリに push すると、Cloudflare が自動で再デプロイします。
- **誰が何をしたか**：コメントの署名と「更新者」の列のほか、ダッシュボードの Workers →（Worker 名）→ ログで、投稿者名・ツール名・対象 ID・時刻を確認できます。リクエストごとの自動ログ（invocation logs）は URL に合言葉が入るため無効にしてあります。
- **独自ドメインにする**：`wrangler.jsonc` に `routes`（`custom_domain: true`）を足し、`workers_dev` を `false` にしてデプロイします。接続 URL も変わります。

## 手元で動かす・手動でデプロイする（開発者向け）

Node.js 22 以上と pnpm を使います（npm・yarn は使いません）。pnpm がなければ `corepack enable pnpm` で入ります（`package.json` の `packageManager` の版が使われます）。

```sh
git clone https://github.com/nackham-log/notion-mcp.git
cd notion-mcp
pnpm install
cp .dev.vars.example .dev.vars   # Windows: copy .dev.vars.example .dev.vars
# .dev.vars に、ローカル用の PROXY_SECRET と NOTION_TOKEN を入れる
pnpm dev
```

別のターミナルで `pnpm inspector` を実行して MCP Inspector を開き、Transport を **Streamable HTTP**、URL を `http://localhost:8787/mcp/<ローカル用の合言葉>` にして Connect します。ローカル用と本番用で、インテグレーションと合言葉を分けると安全です。

```sh
pnpm test         # vitest。Notion API は偽物を使うので、トークンは要らない
pnpm type-check
```

ボタンを使わずにデプロイするときは、次のとおりです。

```sh
pnpm wrangler login
pnpm run deploy                          # 最初に Worker を作る（シークレットがないうちは 404 を返す）
pnpm wrangler secret put PROXY_SECRET    # 値はコマンドを実行すると聞かれる
pnpm wrangler secret put NOTION_TOKEN
```

`wrangler.jsonc` を変えたら `pnpm cf-typegen` で型（`worker-configuration.d.ts`）を作り直します。`pnpm deploy` は pnpm 自体のコマンドと名前が重なるので、デプロイは必ず `pnpm run deploy` で実行します。

## ファイル構成

```
wrangler.jsonc      Workers の設定（Worker 名、vars、ログ）
.dev.vars.example   シークレットの一覧（ボタンの入力欄、ローカル用 .dev.vars のひな形）
package.json        依存とスクリプト。cloudflare.bindings はボタンの入力欄の説明
pnpm-workspace.yaml pnpm の設定（ビルドを許可するパッケージ）
CLAUDE.md           設計メモ（Claude Code などのコーディングエージェント向け）
src/
  index.ts          fetch ハンドラ（合言葉の検査 → MCP ハンドラ）
  server.ts         McpServer の生成とツール登録
  notion.ts         Notion API の薄いラッパー（Notion-Version、再試行、呼び出し回数の上限、日本語のエラー）
  format.ts         Notion の JSON を読みやすい形に整える／簡単な値をプロパティ形式に直す
  tools/            ツール（read.ts・write.ts・comments.ts など）
test/               vitest（Notion API は偽物に差し替えて試す）
```

## うまく動かないとき

- 「インテグレーションにこの操作の権限（機能）がありません」と返ってきたら、「1. Notion で内部インテグレーションを作る」の「機能」を確認します。
- 「このページはインテグレーションに接続されていません」と返ってきたら、Notion でそのページ（か親ページ）の「…」→「接続」にインテグレーションを追加します。
- コメントの一覧で取れるのは未解決のコメントだけです（Notion API の仕様）。
- Notion API には 1 接続あたり 60 秒に 180 回までの制限があります。1 回のツール呼び出しで Notion API を呼ぶのは最大 10 回にしてあります。
- 設計の判断（バージョン、ライブラリの選択など）は `CLAUDE.md` の「実装時の判断」にまとめてあります。

## ライセンス

[MIT](LICENSE)
