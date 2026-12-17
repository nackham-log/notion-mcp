/**
 * 読み取り系ツール（readOnlyHint: true。確認なしで実行してよい）
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { normalizeId } from "../notion";
import { summarizeBlock, summarizePage, summarizeSchema, summarizeSearchResult, titleOf } from "../format";
import { ok, runTool, type ToolDeps } from "./common";
import { isNotFoundLike, resolveDataSource } from "./resolve";

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

/** notion_get_page が 1 回で返す本文の既定の文字数 */
const DEFAULT_MAX_CHARS = 20_000;

const idSchema = (what: string) => z.string().min(1).describe(`${what}の ID、または Notion の URL`);

export function registerReadTools(server: McpServer, deps: ToolDeps) {
	server.registerTool(
		"notion_search",
		{
			title: "Notion を検索",
			description:
				"インテグレーションに接続されたページとデータソース（データベースの表）を、タイトルで検索する。" +
				"query を空にすると最近編集されたものから順に返す。結果の id を他のツールに渡して中身を読む。",
			inputSchema: z.object({
				query: z.string().optional().describe("タイトルに含まれる語。省略すると全件を最近編集した順に返す"),
				type: z
					.enum(["page", "data_source", "all"])
					.default("all")
					.describe("page = ページだけ、data_source = データベース（の表）だけ、all = 両方"),
				limit: z.number().int().min(1).max(50).default(20).describe("返す件数（1〜50）"),
				cursor: z.string().optional().describe("前回の結果の next_cursor。続きを取得するときに渡す"),
			}),
			annotations: READ_ONLY,
		},
		({ query, type, limit, cursor }) =>
			runTool(deps, "notion_search", undefined, async (notion) => {
				const res = await notion.post("/search", {
					...(query ? { query } : {}),
					...(type !== "all" ? { filter: { property: "object", value: type } } : {}),
					sort: { direction: "descending", timestamp: "last_edited_time" },
					page_size: limit,
					...(cursor ? { start_cursor: cursor } : {}),
				});
				return ok({
					results: (res.results ?? []).map(summarizeSearchResult),
					has_more: res.has_more ?? false,
					next_cursor: res.next_cursor ?? null,
				});
			}),
	);

	server.registerTool(
		"notion_get_page",
		{
			title: "ページを読む",
			description:
				"ページのプロパティと本文（Markdown）を取得する。本文が長いときは max_chars で区切って返すので、" +
				"next_offset を offset に渡して続きを読む。",
			inputSchema: z.object({
				page_id: idSchema("ページ"),
				include_content: z.boolean().default(true).describe("本文を含めるか。プロパティだけでよければ false"),
				offset: z.number().int().min(0).default(0).describe("本文の何文字目から返すか（続きを読むとき）"),
				max_chars: z
					.number()
					.int()
					.min(1000)
					.max(30_000)
					.default(DEFAULT_MAX_CHARS)
					.describe("本文を最大何文字返すか"),
			}),
			annotations: READ_ONLY,
		},
		({ page_id, include_content, offset, max_chars }) => {
			const id = normalizeId(page_id);
			return runTool(deps, "notion_get_page", id, async (notion) => {
				const page = await notion.get(`/pages/${id}`);
				const result: Record<string, unknown> = { page: summarizePage(page) };
				if (include_content) {
					const md = await notion.get(`/pages/${id}/markdown`);
					const markdown: string = md.markdown ?? "";
					const end = Math.min(markdown.length, offset + max_chars);
					result.content = {
						markdown: markdown.slice(offset, end),
						offset,
						total_chars: markdown.length,
						next_offset: end < markdown.length ? end : null,
						// Notion 側で読み込みきれなかった（巨大なページ）場合
						truncated_by_notion: md.truncated ?? false,
						unknown_block_ids: md.unknown_block_ids?.length ? md.unknown_block_ids : undefined,
					};
				}
				return ok(result);
			});
		},
	);

	server.registerTool(
		"notion_get_blocks",
		{
			title: "ブロックを読む",
			description:
				"ページやブロックの子ブロックを 1 階層分だけ取得する。notion_get_page の Markdown で足りないとき" +
				"（ブロック ID が必要、表の中身を見たい、など）に使う。has_children が true のブロックは、その id で再度呼ぶと中を読める。",
			inputSchema: z.object({
				block_id: idSchema("ページまたはブロック"),
				limit: z.number().int().min(1).max(100).default(50).describe("返す件数（1〜100）"),
				cursor: z.string().optional().describe("前回の結果の next_cursor"),
			}),
			annotations: READ_ONLY,
		},
		({ block_id, limit, cursor }) => {
			const id = normalizeId(block_id);
			return runTool(deps, "notion_get_blocks", id, async (notion) => {
				const res = await notion.get(`/blocks/${id}/children`, { page_size: limit, start_cursor: cursor });
				return ok({
					blocks: (res.results ?? []).map(summarizeBlock),
					has_more: res.has_more ?? false,
					next_cursor: res.next_cursor ?? null,
				});
			});
		},
	);

	server.registerTool(
		"notion_get_database",
		{
			title: "データベースの構成を見る",
			description:
				"データベースに含まれるデータソース（表）と、各データソースのプロパティ（列）の名前・型・選択肢を取得する。" +
				"notion_query_database の filter や、notion_create_page / notion_update_page の properties を組み立てる前に使う。",
			inputSchema: z.object({
				database_id: idSchema("データベースまたはデータソース"),
			}),
			annotations: READ_ONLY,
		},
		({ database_id }) => {
			const id = normalizeId(database_id);
			return runTool(deps, "notion_get_database", id, async (notion) => {
				let database: any;
				try {
					database = await notion.get(`/databases/${id}`);
				} catch (error) {
					if (!isNotFoundLike(error)) throw error;
					// データソース ID が渡された
					const ds = await notion.get(`/data_sources/${id}`);
					return ok({
						database: ds.parent?.database_id ? { id: ds.parent.database_id } : undefined,
						data_sources: [summarizeDataSource(ds)],
					});
				}

				const sources: any[] = database.data_sources ?? [];
				// API 呼び出しを抑えるため、スキーマを取るのは先頭 5 つまで
				const detailed = await Promise.all(sources.slice(0, 5).map((s) => notion.get(`/data_sources/${s.id}`)));
				return ok({
					database: {
						id: database.id,
						title: titleOf(database),
						url: database.url,
						in_trash: database.in_trash ?? undefined,
					},
					data_sources: [
						...detailed.map(summarizeDataSource),
						...sources.slice(5).map((s) => ({ id: s.id, name: s.name, properties: "（省略。この ID で再度呼ぶと取得できる）" })),
					],
				});
			});
		},
	);

	server.registerTool(
		"notion_query_database",
		{
			title: "データベースの行を検索",
			description:
				"データソース（データベースの表）の行を、フィルタと並べ替えを指定して取得する。" +
				"database_id にはデータベース ID とデータソース ID のどちらを渡してもよい。" +
				"filter と sorts は Notion API の形式（例: {\"property\": \"ステータス\", \"status\": {\"equals\": \"完了\"}}）。" +
				"ステータスのグループ（未着手／進行中／完了）で絞るときは status の group_equals を使う。" +
				"列の名前や選択肢は notion_get_database で確認する。",
			inputSchema: z.object({
				database_id: idSchema("データベースまたはデータソース"),
				filter: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("Notion API の filter オブジェクト。and / or で組み合わせられる"),
				sorts: z
					.array(z.record(z.string(), z.unknown()))
					.optional()
					.describe('並べ替え。例: [{"property": "期限", "direction": "ascending"}]'),
				properties: z
					.array(z.string())
					.optional()
					.describe("返すプロパティ名の一覧。省略するとすべて返す"),
				limit: z.number().int().min(1).max(100).default(20).describe("返す行数（1〜100）"),
				cursor: z.string().optional().describe("前回の結果の next_cursor"),
			}),
			annotations: READ_ONLY,
		},
		({ database_id, filter, sorts, properties, limit, cursor }) => {
			const id = normalizeId(database_id);
			return runTool(deps, "notion_query_database", id, async (notion) => {
				const { dataSource } = await resolveDataSource(notion, id);
				const schema: Record<string, any> = dataSource.properties ?? {};
				// 2026-12-01 から、filter_properties を付けないと行のプロパティはタイトルだけになる
				const wanted = properties?.length ? properties : Object.keys(schema);
				const filterProperties = wanted.map((name) => schema[name]?.id ?? name);

				const res = await notion.post(
					`/data_sources/${dataSource.id}/query`,
					{
						...(filter ? { filter } : {}),
						...(sorts ? { sorts } : {}),
						page_size: limit,
						...(cursor ? { start_cursor: cursor } : {}),
					},
					{ filter_properties: filterProperties },
				);
				return ok({
					data_source: { id: dataSource.id, title: titleOf(dataSource) },
					rows: (res.results ?? []).map((row: any) => {
						const { properties: props, ...rest } = summarizePage(row);
						return { id: rest.id, title: rest.title, url: rest.url, last_edited_time: rest.last_edited_time, properties: props };
					}),
					has_more: res.has_more ?? false,
					next_cursor: res.next_cursor ?? null,
				});
			});
		},
	);
}

function summarizeDataSource(ds: any) {
	return {
		id: ds.id,
		name: titleOf(ds),
		properties: summarizeSchema(ds.properties),
	};
}
