/**
 * McpServer の生成とツールの登録
 *
 * リクエストごとに新しいインスタンスを作る（ステートレス）。
 * ツールは登録した順に tools/list で返るので、毎回同じ順番になる。
 */
import { McpServer } from "@modelcontextprotocol/server";
import type { ToolDeps } from "./tools/common";
import { registerCommentReadTools, registerCommentWriteTools } from "./tools/comments";
import { registerReadTools } from "./tools/read";
import { registerWriteTools } from "./tools/write";

export const SERVER_INFO = { name: "notion-mcp", version: "0.1.0" } as const;

export function createServer(deps: ToolDeps): McpServer {
	const server = new McpServer(SERVER_INFO, {
		instructions:
			"Notion のページとデータベースを読み書きするサーバー。まず notion_search で対象を探し、" +
			"ページは notion_get_page、データベースは notion_get_database → notion_query_database で読む。" +
			"コメントは notion_get_comments で読み、notion_add_comment で書く。書き込み系（notion_create_page / notion_update_page / notion_append_content / notion_update_content / notion_add_comment）は、実行前に内容をユーザーに確認すること。" +
			"本文の末尾への追記は notion_append_content、一部の書き直しは notion_update_content（先に notion_get_page で本文を読み、old_str を正確に写す）。" +
			"書き込み系では author（使っている人の名前）が必要。コメントには末尾に「— 名前」の署名が付き、データベースの行では「更新者」などの列に名前が入る（ページ本文には署名しない）。名前が分からなければユーザーに尋ねる。" +
			"見えるのは、Notion でこのインテグレーションに「接続」したページとその配下だけ。",
	});
	// 読み取り系 → 書き込み系の順に並べる
	registerReadTools(server, deps);
	registerCommentReadTools(server, deps);
	registerWriteTools(server, deps);
	registerCommentWriteTools(server, deps);
	return server;
}
