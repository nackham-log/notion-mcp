# Notion MCP サーバー 実装メモ

このリポジトリに、Notion を操作する自作の MCP サーバーを実装する。
コーディングエージェントはこのメモを仕様として読み、実装すること。
pnpm・シークレット・デプロイなどの共通ルールは、末尾の「12. 共通ルール」にまとめてある。
仕様の確認日は 2026-12-16。バージョンは実装開始時に必ず最新を確認し直すこと。

---

## 1. ゴール

- Cloudflare Workers（無料プラン）で動く、リモート MCP サーバーを作る。
- 主な利用者は Gemini の「カスタム接続（MCP）」。Claude のカスタムコネクタからも使えるようにする。
- 個人利用だけでなく、少人数チームでの共用も想定する。
- Notion へのアクセスは、内部インテグレーション（サービスアカウント相当）のトークン1本で行う。

## 2. 決定済みの設計

| 項目 | 決定内容 |
|---|---|
| 実行環境 | Cloudflare Workers（無料プラン） |
| 言語 / ツール | TypeScript、Node.js（LTS）、**pnpm**、wrangler |
| MCP トランスポート | Streamable HTTP（ステートレス）。セッションや Durable Objects は使わない |
| エンドポイント | `POST /mcp/<PROXY_SECRET>` のみ |
| クライアント認証 | URL パスに埋め込んだ合言葉（`PROXY_SECRET`）。一致しないパスはすべて **404** |
| Notion 認証 | 内部インテグレーションのトークン（`ntn_...`）を Worker シークレット `NOTION_TOKEN` に保存 |
| Notion の権限範囲 | インテグレーションに「接続」されたページ・データベースとその配下だけ |

### 採用しないもの（今回は）

- **OAuth（公開インテグレーション）**：将来の拡張として 9 章に記載するだけ。今回は実装しない。
- MCP 認可（Worker を OAuth 認可サーバーにする構成）：実装しない。
- セッション管理（`Mcp-Session-Id`）、SSE の再開、サーバーからの通知：実装しない。

## 3. 参考：既存の GAS プロキシ（同じ「合言葉入り URL」方式）

既存の構成では、Worker は GAS に中継するだけだった。今回は GAS を使わず、Worker 自体が MCP サーバーになる。
パスの合言葉チェックと、404 / 405 / 202 の返し方はこれを踏襲する。

```js
// Cloudflare Worker  —  https://<worker>.workers.dev/mcp/<PROXY_SECRET>
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname !== `/mcp/${env.PROXY_SECRET}`) return new Response('Not found', { status: 404 });
    if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

    const res = await fetch(`${env.GAS_URL}?key=${env.GAS_KEY}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: await req.text(),
      redirect: 'follow', // 302 → GET を自動で追う
    });
    const text = await res.text();
    // 通知（本文なし）には 202 を返す
    if (!text) return new Response(null, { status: 202 });
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } });
  },
};
```

## 4. 仕様バージョン（2026-12-16 時点で確認）

### MCP

- 最新の仕様は **2026-07-28**。前の版は 2025-11-25。
  - 2026-07-28 ではプロトコルがステートレスになった。`initialize` ハンドシェイクと `Mcp-Session-Id` が廃止され、各リクエストの `_meta` にプロトコルバージョンなどが入る。サーバーは `server/discover` を実装する必要がある。
  - `ping`、`logging/setLevel` は廃止。HTTP GET エンドポイントも廃止。
  - 変更点: https://modelcontextprotocol.io/specification/2026-07-28/changelog
- Gemini などのクライアントは、まだ 2025 年版（`initialize` あり）で接続してくる可能性がある。**両方の世代に応答できること**が必須。
- 公式 TypeScript SDK v2（`@modelcontextprotocol/server`、確認時点の最新は 2.5.0）の `createMcpHandler()` を使えば、2026-07-28 と 2025 年版のステートレス接続を同じハンドラで処理できる（既定の `legacy: 'stateless'`）。自前で JSON-RPC を書かず、これを使うこと。
  - 移行ガイド: https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28
  - 旧 v1 の `@modelcontextprotocol/sdk` は使わない。
  - Cloudflare の `agents` パッケージ（`agents/mcp/server` の `createMcpHandler`）でもよいが、依存を減らすため公式 SDK を優先する。

### Notion API

- ヘッダー `Notion-Version: 2026-03-11` を使う（確認時点の最新）。
  - 2025-09-03 で「データベース」と「データソース」が分かれた。行の検索は `POST /v1/data_sources/{data_source_id}/query`。データベース ID とデータソース ID は別物なので、データベース ID を受け取ったら `GET /v1/databases/{id}` でデータソース ID を引く。
  - 2026-03-11 で `archived` が `in_trash` に置き換わった。ブロック追加の `after` は `position` オブジェクトになった。
  - 変更点: https://developers.notion.com/reference/changes-by-version
- **Markdown API** が使える。LLM 向けにはこちらを優先する。
  - `GET /v1/pages/{id}/markdown`：ページ本文を Markdown で取得
  - `PATCH /v1/pages/{id}/markdown`：本文の追記・置換（`update_content` / `replace_content`）
  - `POST /v1/pages` に `markdown` を渡して作成
  - 大きい書き込みは非同期になる場合がある（`allow_async`、非同期タスクの取得 API）。
- クライアントは `@notionhq/client`（確認時点 5.35.x）か、`fetch` の薄いラッパーのどちらでもよい。Markdown API や新しいエンドポイントに SDK が追いついていない場合は `fetch` で直接呼ぶ。

## 5. ツール案

ツール名は `notion_` で始める。`tools/list` は毎回同じ順番で返す（仕様上の推奨）。
返り値は LLM が読みやすいよう、Notion の生 JSON をそのまま返さず、必要な項目だけに整形する。長い結果は切り詰め、続きのカーソルを返す。

### 読み取り系（確認なしで実行してよい）

| ツール | 内容 | 主な API |
|---|---|---|
| `notion_search` | タイトルでページ・データソースを検索 | `POST /v1/search` |
| `notion_get_page` | ページのプロパティと本文（Markdown）を取得 | `GET /v1/pages/{id}`、`GET /v1/pages/{id}/markdown` |
| `notion_get_blocks` | ブロック単位で子要素を取得（Markdown で足りない時用） | `GET /v1/blocks/{id}/children` |
| `notion_get_database` | データベースのデータソース一覧とプロパティ定義 | `GET /v1/databases/{id}`、`GET /v1/data_sources/{id}` |
| `notion_query_database` | データソースの行をフィルタ・ソートして取得 | `POST /v1/data_sources/{id}/query` |

### 書き込み系（実行前に確認が必要）

| ツール | 内容 | 主な API |
|---|---|---|
| `notion_create_page` | ページ作成（親ページ配下、またはデータソースの行として） | `POST /v1/pages`（`markdown` 可） |
| `notion_update_page` | プロパティ更新、ゴミ箱へ移動（`in_trash`） | `PATCH /v1/pages/{id}` |
| `notion_append_content` | 本文の末尾に Markdown を追記 | `PATCH /v1/pages/{id}/markdown` または `PATCH /v1/blocks/{id}/children` |
| `notion_update_content` | 本文の一部を検索して置き換える（2026-12-19 追加） | `PATCH /v1/pages/{id}/markdown`（`update_content`） |

### 書き込みツールの確認ルール

- ツール定義に annotations を付ける。読み取り系は `readOnlyHint: true`、書き込み系は `readOnlyHint: false`、ゴミ箱移動や置換は `destructiveHint: true`。クライアントはこれを見てユーザーに確認を出す。
- ツールの description にも「実行前にユーザーへ内容を確認すること」と明記する（Gemini が annotations を見ない場合の保険）。
- 本文の全置換（`replace_content`）と完全削除は今回は提供しない。ゴミ箱への移動までにとどめる。

## 6. レート制限とエラー

- Notion API の制限は、接続ごとに 60 秒あたり 180 回（Business / Enterprise は 600 回）。平均すると毎秒 3 回ほど。ワークスペース全体の上限もある。
- Worker 内で 1 回のツール呼び出しが何十回も API を叩かないようにする（ページング取得は上限を設ける）。
- 429 / 529 のときは `Retry-After`（本文の `additional_data.retry_after` も可）を読んで、短ければ 1 回だけ待って再試行。長ければエラーとして返す。
- Workers 無料プランは 1 リクエストあたりのサブリクエスト数と CPU 時間に上限がある。1 ツール呼び出しで呼ぶ Notion API は多くても 10 回程度に抑える。
- Notion のエラー（404 = インテグレーションに共有されていない、など）は、`isError: true` のツール結果として、原因と対処を日本語で返す。例：「このページはインテグレーションに接続されていません。ページの「…」→「接続」から追加してください。」

## 7. セキュリティ

- `PROXY_SECRET` と `NOTION_TOKEN` は `wrangler secret put` で登録する。コード、`wrangler.jsonc`、Git には絶対に入れない。ローカルは `.dev.vars`（`.gitignore` に追加）。
- パスが一致しない場合は 404 だけを返し、理由を書かない。POST 以外は 405。
- 合言葉の比較は定数時間比較にする。
- ログにトークンや合言葉、ページ本文を出さない。
- 誰が何をしたかを残したい場合に備え、ツール名・対象 ID・時刻だけを `console.log` に出す（Workers Logs で確認できる）。Notion 上の作成者はすべてインテグレーション（ボット）名になる点に注意。
- 合言葉を変えたいときは、シークレットを差し替えて再デプロイ、クライアントの URL を更新するだけで済むようにする。

## 8. プロジェクト構成と手順（案）

```
notion-mcp/
  CLAUDE.md            ← このメモ
  package.json         ← name は "notion-mcp"（Worker 名と同じ）
  pnpm-workspace.yaml  ← pnpm の設定（allowBuilds）。packages は書かない
  pnpm-lock.yaml
  tsconfig.json
  wrangler.jsonc
  .dev.vars            ← ローカル用シークレット（Git 管理外）
  .gitignore
  src/
    index.ts           ← fetch ハンドラ（パス検査 → MCP ハンドラ）
    server.ts          ← McpServer の生成とツール登録
    notion.ts          ← Notion API ラッパー（Notion-Version、リトライ、整形）
    tools/             ← ツールごとのファイル
  test/                ← vitest（Notion API は偽物の fetch に差し替え。11 章を参照）
```

- パッケージ管理は「12. 共通ルール」に従う（pnpm だけ）。
- 主な依存：`@modelcontextprotocol/server`、`zod`（入力スキーマ）、必要なら `@notionhq/client`。開発用に `wrangler`、`typescript`、`@cloudflare/workers-types`（または `wrangler types`）、`vitest`。
- `wrangler.jsonc` の `compatibility_date` は作成日に近い日付にし、必要なら `nodejs_compat` を付ける。
- スクリプト例：`pnpm dev`（`wrangler dev`）、`pnpm run deploy`（`wrangler deploy`）、`pnpm test`、`pnpm type-check`。スクリプト名は「12. 共通ルール」の表にそろえる。

### 動作確認

1. `pnpm dev` で起動し、MCP Inspector（`npx @modelcontextprotocol/inspector`、pnpm なら `pnpm dlx`）で `http://localhost:8787/mcp/<合言葉>` に接続してツール一覧と各ツールを試す。
2. 2025 年版クライアント（`initialize` あり）と 2026-07-28 版クライアントの両方で動くことを確認する。
3. 違うパス・GET リクエストで 404 / 405 になることを確認する。
4. デプロイ後、Gemini のカスタム接続に `https://<worker>.workers.dev/mcp/<合言葉>` を登録して試す。

### Notion 側の準備（README にも書く）

1. https://www.notion.so/profile/integrations で「内部インテグレーション」を作る（ワークスペースのオーナー権限が必要）。
2. 機能（読み取り・更新・挿入・コメント）を必要な分だけ有効にする。
3. トークン（`ntn_...`）を `wrangler secret put NOTION_TOKEN` で登録する。
4. 使いたいページ（親ページ）の「…」→「接続」でインテグレーションを追加する。配下のページも対象になる。

## 9. 将来の拡張（今回は実装しない）

- **OAuth（公開インテグレーション）**：メンバーごとに見えるページを分けたい、Notion の履歴に本人名を残したい、オーナー以外が自分の権限で使いたい、という場合に移行する。Worker を MCP の認可サーバーにし、トークンを KV に保存して更新する実装が必要になる。
- コメントの取得・追加ツール、ビュー API、ミーティングノートの検索。
- 合言葉 URL に加え、Cloudflare Access などでの保護。

## 10. 実装時の注意

- 上記のバージョンや API は変わりやすい。実装前に以下を確認し、違っていたらこのメモより公式ドキュメントを優先する。
  - MCP 仕様: https://modelcontextprotocol.io/specification/latest
  - MCP TypeScript SDK v2: https://ts.sdk.modelcontextprotocol.io/v2/
  - Notion API バージョン: https://developers.notion.com/reference/versioning
  - Notion 変更履歴: https://developers.notion.com/page/changelog
- このメモと違う判断をした場合は、このファイルに理由を追記すること。

---

## 11. 実装時の判断（2026-12-17）

実装開始時に公式ドキュメントとパッケージを確認し、メモと違う判断をしたものをここに残す。

### バージョン

- **Notion-Version は `2026-12-01`**（メモは 2026-03-11）。確認時点で新しい版が出ていた（[アップグレードガイド](https://developers.notion.com/guides/get-started/upgrade-guide-2026-12-01)）。このサーバーに関係する変更と対応：
  - 検索・データソースのクエリの結果は、`filter_properties` を付けないとタイトルしか返らない → `notion_query_database` はデータソースのスキーマを読み、全プロパティ（または指定されたもの）の ID を `filter_properties` に付ける。`notion_search` はタイトルだけで足りるのでそのまま。
  - ステータスの `equals` は選択肢の名前だけに一致する。グループで絞るときは `group_equals` → ツールの説明に書いた。
  - Markdown の既定が `v2` になり、`v1` を送ると 400 → `markdown_version` は送らない（既定の v2 を使う）。
  - `replace_content_range` は廃止 → もともと使っていない。
  - 人の `name` が `null` になりうる → メールアドレス、ID の順にフォールバックする。
- **MCP SDK は `@modelcontextprotocol/server` 2.5.0**（メモどおり）。`createMcpHandler(factory)` の既定（`legacy: 'stateless'`）で、2026-07-28 版と 2025 年版の両方に応答することをテストで確認した。
  - `responseMode: 'json'` は使わない。指定すると毎リクエスト警告ログが出るため。既定の `auto` でも、通知を送らないので応答は JSON 1 つになる（2025 年版の応答は SDK の仕様で SSE 形式になる）。

### ライブラリ

- **`@notionhq/client` は使わず、`fetch` の薄いラッパー（`src/notion.ts`）にした**。理由：
  - SDK（5.35.2）の既定の Notion-Version が `2025-09-03` で、型も 2026-03-11 以降（`in_trash`、`position` など）に追いついていない部分がある。
  - 429 / 529 の再試行（短い `Retry-After` なら 1 回だけ）と、1 ツール呼び出しあたりの API 呼び出し回数の上限（10 回）を自分で制御したい。SDK にも再試行はあるが、Workers の時間制限に合わせて細かく決めたかった。
  - 依存とバンドルを小さくできる。
- **テストは `@cloudflare/vitest-pool-workers` ではなく、素の vitest（Node で実行）にした**。確認時点の vitest-pool-workers 0.23.0 は vitest 4 と古い wrangler（4.124）に固定されていて、ワークスペースの wrangler と二重になるため。コードは `cloudflare:workers` に依存しないように書き（env は fetch の引数で受け取る）、Notion API は偽物の fetch に差し替えて試す。2026-07-28 版と 2025 年版のクライアントは、公式の `@modelcontextprotocol/client` 2.5.0 を開発用依存に入れて再現している。
- wrangler は `^4.173.1` にした。4.175.0 は公開直後で、pnpm の公開後待機期間（minimumReleaseAge）に引っかかり、`pnpm-workspace.yaml` に除外設定が自動で足されるため。

### 実装の細部

- **本文の追記（`notion_append_content`）は `PATCH /v1/pages/{id}/markdown` の `insert_content`（`position: { type: "end" }`）を使う**。ドキュメント上 `insert_content` は非推奨（`update_content` / `replace_content` を推奨）だが、`update_content` は検索置換で末尾追記ができず、`replace_content` は全置換で今回は提供しない方針のため。2026-12-01 でも `position` が `start` / `end` の動作は変わらないと明記されている。廃止されたら `PATCH /v1/blocks/{id}/children` に切り替える。
- **合言葉の比較**：Workers の `crypto.subtle.timingSafeEqual` は Node にないので、両方を SHA-256 にしてから XOR で比べる（長さも漏れない）。
- **ログ**：`wrangler.jsonc` で `observability.logs.invocation_logs: false` にした。自動のリクエストログには URL（＝合言葉）が残るため。ツールのログ（`console.log`）だけを残す。
- **データベース ID とデータソース ID**：ユーザーはどちらを渡すか分からないので、まずデータソースとして取得し、404 ならデータベースとして取得して、データソースが 1 つならそれを使う（複数なら選んでもらう）。
- **プロパティの書き込み**：LLM が簡単な値（文字列・数値・配列など）を渡せるよう、スキーマの型を見て Notion の形式に変換する。Notion の形式（`{ "select": { "name": ... } }` など）で渡されたときはそのまま使う。スキーマにない名前はエラーにする（打ち間違いで意図しない値を送らないため）。
- **`notion_create_page` の親の判定**：`parent_type: "auto"` のときは、データソース → データベースの順に試し、どちらでもなければページとして扱う。
- **本文の長さ**：`notion_get_page` は本文を既定 20,000 文字ずつ返し、`next_offset` で続きを読む。ツールの結果全体も 40,000 文字で切る。
- **接続 URL**：メモどおり `*.workers.dev` にした（`workers_dev: true`）。独自ドメインへの移し方は README に書いた。

### コメントのツール（2026-12-17 追加）

- 9 章で「将来の拡張」としていたコメントの取得・追加を、ユーザーの依頼で前倒しして実装した（`src/tools/comments.ts`）。
  - `notion_get_comments`：`GET /v1/comments?block_id=`。未解決のコメントだけが返る（API の仕様）。最大 3 ページ（300 件）まで読み、`discussion_id` ごとにまとめて返す。
  - `notion_add_comment`：`POST /v1/comments`。`parent.page_id`（新しいコメント）か `discussion_id`（返信）のどちらか一方。本文は `rich_text` ではなく `markdown`（2026-04 追加。インライン装飾のみ）で送る。表示名（`display_name`）は変えず、本文の末尾に下の「投稿者の署名」を付ける。
  - コメントの編集・削除・解決（`PATCH` / `DELETE /v1/comments/{id}`）は、本文の削除を提供しない方針に合わせて実装しない。
- インテグレーションの機能「コメントを読み取る」「コメントを挿入」が必要。手順は README の「コメント機能を有効にする」。

### 投稿者名の残し方（2026-12-17 追加・同日見直し）

- チームで使うときに「だれが」が分かるよう、ユーザーと相談して次の経緯で決めた。
  1. コメントの表示名を `Notion MCP (投稿者名)` にし、名前をメンバーごとの合言葉 URL からサーバー側で決める方式を一度実装した → メンバーごとのシークレット管理が一般の人には難しいため取りやめ。合言葉は 2 章どおり `PROXY_SECRET` 1 つ。
  2. 書き込み系に必須の引数 `author` を足し、本文の末尾に `— 投稿者名` を付けた → 本文の追記のたびに署名が挟まりノイズになるため、ページ本文への署名は取りやめ（ユーザーの決定）。
  3. 現在の形（ユーザーの決定「案 1 と 3」）：
     - コメント（`notion_add_comment`）だけ、末尾に空行をはさんで `— 投稿者名` を付ける。
     - データベースの行の作成・更新・本文追記では、`vars.AUTHOR_PROPERTY`（既定「更新者」）の列がテキストかセレクトなら投稿者名を入れる。`properties` で明示された値は上書きしない。ユーザー型は Notion のユーザー ID が要るので対象外。本文追記ではページを読み直して列を更新するので、API 呼び出しが 2 回増える（失敗しても追記自体は成功として返し、`author_property_updated: false` を付ける）。
     - 投稿者名を Workers のログ（`author`）に残す。管理者が調べるための記録。
- Notion の「更新履歴」の名前は API では変えられない（作成者・更新者はインテグレーション固定）。本人名を出すには OAuth（9 章）が必要。
- 名前はクライアント（LLM）の申告なので、なりすましは防げない。README に明記した。名前が分からないときはユーザーに尋ねるよう、引数の説明とサーバーの instructions に書いた。
- `author` は書き込み系 5 ツールすべてで必須。空白だけの名前はエラー。50 文字までに切り、改行は空白にする。
- 名前の例は「nackham Log」にする（note 記事のスクショに本名を出さないため。ユーザーの指示）。

### 公開用リポジトリと「Deploy to Cloudflare」ボタン（2026-12-17 追加）

- 公開先は `github.com/nackham-log/notion-mcp`（MIT）。README のボタンから、読者が自分の Cloudflare アカウントにデプロイできるようにした。
- ボタンの入力欄：シークレットは `.dev.vars.example` の名前（値は空にして、既定値のままデプロイされないようにした）、説明文は `package.json` の `cloudflare.bindings`、普通の変数は `wrangler.jsonc` の `vars`。KV などのリソースは使わない。
- `wrangler.jsonc` の `secrets.required` は外した。`wrangler deploy` が未登録のシークレットで失敗するため、新しい Worker を作るボタンの初回デプロイで止まるおそれがある。代わりに、シークレットが空または 16 文字未満なら `src/index.ts` で 404 を返す。
- `secrets.required` がないと `wrangler types` の `Env` にシークレットが出ないので、`export default` は自前の `NotionMcpEnv` 型で `satisfies` する。
- Workers Builds は `package.json` の `packageManager`（pnpm）を corepack で使う。

---

### 本文の一部の書き直し（2026-12-19 追加）

- `notion_update_content` を足した（`src/tools/write.ts`）。`PATCH /v1/pages/{id}/markdown` の `update_content`（`content_updates` に `old_str` / `new_str` / `replace_all_matches`）を使う。公式の Notion MCP の update_content と同じ「検索して置き換える」方式で、LLM が本文を読んでから一部だけを直せる。
- 全置換（`replace_content`）と完全削除を提供しない方針は変えない。`allow_deleting_content` は常に `false` にし、子ページ・データベースを消す変更は Notion 側で `validation_error` になる。
- 削除の可否：`new_str` は空文字を許す（その部分を消せる）。本文の一部の文や段落を消す用途があり、子ページ・DB は上の設定で守られるため（案 A。ユーザーが選んでいないので推奨案で実装した。置き換えのみにするなら `new_str` を `min(1)` にする）。
- `old_str === new_str` の項目は API を呼ぶ前にエラーにする。
- 1 回に送れるのは 20 件まで（API の上限は 100 件）。実行前にユーザーへ変更前と変更後を並べて確認してもらうので、確認しきれる量に抑えるため。
- `allow_async` は使わない。非同期（202）だと `warnings`（`no_match` など、一致しなかった項目の報告）が返らないため。`markdown_version` も送らず既定（v1）にする。
- 応答の `markdown`（書き直した後の本文全体）は返さない。長い本文で LLM の文脈を圧迫するので、各 edit について `new_str` が最初に現れる箇所の前後 60 文字の抜粋（1 件 400 文字まで、空の `new_str` や見つからないときは `null`）だけを返す。
- Notion の `validation_error`（一致しない・複数一致・子ページ / DB の削除）は `ToolInputError` に変え、「ページは変更していません」とよくある原因（`notion_get_page` で読み直す等）を返す。それ以外の `NotionError` は `runTool` に任せる。
- データベースの行の「更新者」を入れる処理は、`notion_append_content` と共通の `recordAuthorOnPage`（列なし → `undefined`、成功 → `true`、失敗 → `false`）に切り出した。失敗しても本文の変更は成功として返す。

## 12. 共通ルール

### パッケージ管理（pnpm だけ）

- **pnpm だけを使う**。`npm install`・`yarn`・`package-lock.json` は使わない。版は `package.json` の `packageManager` に合わせる。
- `allowBuilds` などの pnpm の設定は `pnpm-workspace.yaml` に書く（単体のプロジェクトでもこのファイルに書く）。

### スクリプト名

| スクリプト | 内容 |
|---|---|
| `pnpm dev` | `wrangler dev`（ローカル起動） |
| `pnpm run deploy` | `wrangler deploy`。`pnpm deploy` は pnpm 自体のコマンドと重なるので、必ず `run` を付ける |
| `pnpm cf-typegen` | `wrangler types`（設定を変えたら型を作り直す） |
| `pnpm type-check` | `tsc --noEmit` |
| `pnpm test` | vitest |

### シークレットとセキュリティ

- トークン・合言葉などは `wrangler secret put` で登録する。コード、`wrangler.jsonc`、Git には絶対に入れない。
- ローカル用の値は `.dev.vars` に書き、`.gitignore` に入れる。値の形だけを示した `.dev.vars.example` を Git に入れる。
- ログにトークン・合言葉・ユーザーのデータ本文を出さない。
- ローカル用と本番用で、シークレットの値を分ける。
- デプロイ済みの Worker 名（`wrangler.jsonc` の `name`）は変えない（URL・シークレットが別物になるため）。

### 書き方

- README・CLAUDE.md・コメントは日本語で書く。
- メモの設計と違う判断をしたら、このファイルに理由を追記する。
- 名前の例は「nackham Log」にする。
