/**
 * コメントの読み書き
 *
 * - notion_get_comments（読み取り）：ページまたはブロックの未解決のコメントを、スレッド（discussion）ごとにまとめて返す
 * - notion_add_comment（書き込み）：ページへの新しいコメント、または既存スレッドへの返信
 *
 * インテグレーションの「機能」で「コメントを読み取る」「コメントを挿入」を有効にしておく必要がある。
 * コメントの編集・削除・解決は提供しない。
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { normalizeId } from "../notion";
import { plainText } from "../format";
import { AUTHOR_DESCRIPTION, CONFIRM_NOTE, ok, runTool, ToolInputError, withSignature, type ToolDeps } from "./common";

/** 1 回のツール呼び出しでコメント一覧を何ページ分まで読むか（1 ページ最大 100 件） */
const MAX_COMMENT_PAGES = 3;

export function registerCommentReadTools(server: McpServer, deps: ToolDeps) {
	server.registerTool(
		"notion_get_comments",
		{
			title: "コメントを読む",
			description:
				"ページ（またはブロック）に付いている未解決のコメントを、スレッドごとにまとめて取得する。解決済みのコメントは取得できない。" +
				"ページ ID ではページ全体へのコメントが、ブロック ID ではその段落などへのインラインコメントが返る（ブロック ID は notion_get_blocks で調べる）。" +
				"返信するときは、結果の discussion_id を notion_add_comment に渡す。",
			inputSchema: z.object({
				id: z.string().min(1).describe("ページまたはブロックの ID、または Notion の URL"),
				cursor: z.string().optional().describe("前回の結果の next_cursor"),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
		},
		({ id: rawId, cursor }) => {
			const id = normalizeId(rawId);
			return runTool(deps, "notion_get_comments", id, async (notion) => {
				const comments: any[] = [];
				let next: string | null = cursor ?? null;
				let hasMore = false;
				for (let i = 0; i < MAX_COMMENT_PAGES; i++) {
					const res = await notion.get("/comments", { block_id: id, page_size: 100, start_cursor: next ?? undefined });
					comments.push(...(res.results ?? []));
					hasMore = res.has_more ?? false;
					next = res.next_cursor ?? null;
					if (!hasMore || !next) break;
				}

				// スレッド（discussion_id）ごとにまとめる。古い順
				const threads = new Map<string, any[]>();
				for (const c of comments) {
					const list = threads.get(c.discussion_id) ?? [];
					list.push(summarizeComment(c));
					threads.set(c.discussion_id, list);
				}
				return ok({
					discussions: [...threads.entries()].map(([discussion_id, items]) => ({
						discussion_id,
						...(items[0]?.property_id ? { property_id: items[0].property_id } : {}),
						comments: items.map(({ property_id: _p, ...rest }) => rest),
					})),
					total_comments: comments.length,
					has_more: hasMore,
					next_cursor: hasMore ? next : null,
				});
			});
		},
	);
}

export function registerCommentWriteTools(server: McpServer, deps: ToolDeps) {
	server.registerTool(
		"notion_add_comment",
		{
			title: "コメントを追加",
			description:
				"ページに新しいコメントを付ける（page_id）か、既存のスレッドに返信する（discussion_id。notion_get_comments で調べる）。" +
				"どちらか一方を指定する。本文は太字・斜体・リンク・インラインコードなどの装飾だけが使える（見出しや箇条書きは使えない）。" +
				"コメントの末尾には「— 投稿者名」の署名が自動で付く。" +
				CONFIRM_NOTE,
			inputSchema: z.object({
				page_id: z.string().optional().describe("コメントを付けるページの ID、または Notion の URL"),
				discussion_id: z.string().optional().describe("返信するスレッドの discussion_id"),
				text: z.string().min(1).max(1900).describe("コメント本文（Markdown のインライン装飾が使える）。署名は自分で書かない"),
				author: z.string().min(1).max(50).describe(AUTHOR_DESCRIPTION),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		({ page_id, discussion_id, text, author }) => {
			if (!page_id === !discussion_id) {
				return Promise.resolve({
					content: [{ type: "text" as const, text: "page_id と discussion_id のどちらか一方だけを指定してください。" }],
					isError: true,
				});
			}
			const target = page_id ? normalizeId(page_id) : discussion_id!.trim();
			return runTool(deps, "notion_add_comment", target, async (notion) => {
				if (!text.trim()) throw new ToolInputError("コメント本文が空です。");
				const comment = await notion.post("/comments", {
					...(page_id ? { parent: { page_id: target } } : { discussion_id: target }),
					markdown: withSignature(text, author),
				});
				return ok({
					created: {
						id: comment.id,
						discussion_id: comment.discussion_id,
					},
				});
			}, author);
		},
	);
}

function summarizeComment(c: any) {
	return {
		id: c.id,
		author: c.display_name?.resolved_name ?? c.created_by?.name ?? c.created_by?.id ?? null,
		created_time: c.created_time,
		text: plainText(c.rich_text),
		...(c.attachments?.length ? { attachments: c.attachments.length } : {}),
		...(c.property_id ? { property_id: c.property_id } : {}),
	};
}
