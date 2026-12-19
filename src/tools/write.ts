/**
 * 書き込み系ツール（readOnlyHint: false。実行前にユーザーの確認が必要）
 *
 * 本文の全置換（replace_content）と完全削除は提供しない。ゴミ箱への移動（in_trash）までにとどめる。
 * 本文の一部の書き直し（update_content の検索置換）は提供する。子ページ・データベースは消さない。
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { normalizeId, NotionError, type NotionClient } from "../notion";
import { schemaTypes, summarizePage, toNotionProperties, toRichText } from "../format";
import { AUTHOR_DESCRIPTION, authorPropertyValue, CONFIRM_NOTE, ok, requireAuthor, runTool, ToolInputError, type ToolDeps } from "./common";
import { isNotFoundLike, resolveDataSource } from "./resolve";

const propertiesSchema = z
	.record(z.string(), z.unknown())
	.describe(
		"プロパティ名 → 値。値は簡単な形でよい：テキスト・タイトルは文字列、数値、チェックボックスは true/false、" +
			'セレクト・ステータスは選択肢の名前、マルチセレクトは名前の配列、日付は "2026-12-17" か {"start": ..., "end": ...}、' +
			"リレーションはページ ID の配列、ユーザーはユーザー ID の配列。Notion API の形式（{\"select\": {\"name\": ...}} など）も使える。",
	);

export function registerWriteTools(server: McpServer, deps: ToolDeps) {
	server.registerTool(
		"notion_create_page",
		{
			title: "ページを作成",
			description:
				"新しいページを作る。親がページならその子ページに、親がデータベース（データソース）ならその行になる。" +
				"本文は Markdown で渡せる。データベースに「更新者」などの列があれば、author が自動で入る。" +
				"データベースの行にするときは、先に notion_get_database で列の名前と選択肢を確かめる。" +
				CONFIRM_NOTE,
			inputSchema: z.object({
				parent_id: z.string().min(1).describe("親ページ、データベース、またはデータソースの ID（または URL）"),
				parent_type: z
					.enum(["auto", "page", "database"])
					.default("auto")
					.describe("親の種類。auto なら ID から判定する。database はデータベースとデータソースの両方を含む"),
				title: z.string().optional().describe("ページのタイトル。省略すると本文の最初の # 見出しがタイトルになる"),
				markdown: z.string().optional().describe("本文（Markdown）。署名は書かない"),
				properties: propertiesSchema.optional().describe("データベースの行にするときの、タイトル以外のプロパティ"),
				author: z.string().min(1).max(50).describe(AUTHOR_DESCRIPTION),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		({ parent_id, parent_type, title, markdown, properties, author }) => {
			const parentId = normalizeId(parent_id);
			return runTool(deps, "notion_create_page", parentId, async (notion) => {
				requireAuthor(author);
				const dataSource = await findParentDataSource(notion, parentId, parent_type);

				let parent: Record<string, string>;
				let notionProperties: Record<string, unknown> = {};
				if (dataSource) {
					parent = { type: "data_source_id", data_source_id: dataSource.id };
					const types = schemaTypes(dataSource.properties);
					notionProperties = toNotionProperties(properties ?? {}, types);
					if (title !== undefined) {
						const titleName = Object.keys(types).find((name) => types[name] === "title");
						if (titleName) notionProperties[titleName] = { title: toRichText(title) };
					}
					// 「更新者」などの列があれば投稿者名を入れる（明示された値は上書きしない）
					if (!(deps.authorProperty && properties && deps.authorProperty in properties)) {
						Object.assign(notionProperties, authorPropertyValue(deps.authorProperty, dataSource.properties, author));
					}
				} else {
					if (properties && Object.keys(properties).length > 0) {
						throw new ToolInputError(
							"親が通常のページのときは、タイトル以外のプロパティは指定できません。データベースの行として作るなら、データベースの ID を parent_id に渡してください。",
						);
					}
					parent = { type: "page_id", page_id: parentId };
					if (title !== undefined) notionProperties = { title: { title: toRichText(title) } };
				}

				if (title === undefined && !markdown) {
					throw new ToolInputError("title か markdown のどちらかを指定してください。");
				}

				const page = await notion.post("/pages", {
					parent,
					...(Object.keys(notionProperties).length ? { properties: notionProperties } : {}),
					...(markdown ? { markdown } : {}),
				});
				const summary = summarizePage(page);
				return ok({ created: { id: summary.id, title: summary.title, url: summary.url, parent: summary.parent } });
			}, author);
		},
	);

	server.registerTool(
		"notion_update_page",
		{
			title: "ページのプロパティを更新",
			description:
				"ページのタイトルやプロパティ（データベースの列の値）を更新する。in_trash: true でゴミ箱へ移動、false でゴミ箱から戻す。" +
				"本文は変更しない（本文の追記は notion_append_content、書き直しは notion_update_content）。データベースに「更新者」などの列があれば、author が自動で入る。" +
				"ゴミ箱へ移動する前は特に、対象のページ名をユーザーに示して確認する。" +
				CONFIRM_NOTE,
			inputSchema: z.object({
				page_id: z.string().min(1).describe("ページの ID、または Notion の URL"),
				title: z.string().optional().describe("新しいタイトル"),
				properties: propertiesSchema.optional(),
				in_trash: z.boolean().optional().describe("true = ゴミ箱へ移動、false = ゴミ箱から戻す"),
				author: z.string().min(1).max(50).describe(AUTHOR_DESCRIPTION),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
		},
		({ page_id, title, properties, in_trash, author }) => {
			const id = normalizeId(page_id);
			return runTool(deps, "notion_update_page", id, async (notion) => {
				const hasProps = properties && Object.keys(properties).length > 0;
				if (title === undefined && !hasProps && in_trash === undefined) {
					throw new ToolInputError("title、properties、in_trash のどれかを指定してください。");
				}

				requireAuthor(author);

				let notionProperties: Record<string, unknown> | undefined;
				if (title !== undefined || hasProps || deps.authorProperty) {
					// プロパティの型を知るため、今のページを読む
					const current = await notion.get(`/pages/${id}`);
					const types = schemaTypes(current.properties);
					notionProperties = toNotionProperties(properties ?? {}, types);
					if (title !== undefined) {
						const titleName = Object.keys(types).find((name) => types[name] === "title") ?? "title";
						notionProperties[titleName] = { title: toRichText(title) };
					}
					if (!(deps.authorProperty && properties && deps.authorProperty in properties)) {
						Object.assign(notionProperties, authorPropertyValue(deps.authorProperty, current.properties, author));
					}
					if (Object.keys(notionProperties).length === 0) notionProperties = undefined;
				}

				const page = await notion.patch(`/pages/${id}`, {
					...(notionProperties ? { properties: notionProperties } : {}),
					...(in_trash !== undefined ? { in_trash } : {}),
				});
				const summary = summarizePage(page);
				return ok({
					updated: { id: summary.id, title: summary.title, url: summary.url, in_trash: page.in_trash ?? false },
					properties: summary.properties,
				});
			}, author);
		},
	);

	server.registerTool(
		"notion_append_content",
		{
			title: "本文に追記",
			description:
				"ページ本文の末尾に Markdown を追記する。既存の本文は変更・削除しない（一部の書き直しは notion_update_content）。本文に署名は付けない。" +
				"データベースの行で「更新者」などの列があれば、author が自動で入る。" +
				CONFIRM_NOTE,
			inputSchema: z.object({
				page_id: z.string().min(1).describe("ページの ID、または Notion の URL"),
				markdown: z.string().min(1).describe("追記する内容（Markdown）。署名は書かない"),
				author: z.string().min(1).max(50).describe(AUTHOR_DESCRIPTION),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		({ page_id, markdown, author }) => {
			const id = normalizeId(page_id);
			return runTool(deps, "notion_append_content", id, async (notion) => {
				requireAuthor(author);
				const res = await notion.patch(`/pages/${id}/markdown`, {
					type: "insert_content",
					insert_content: { content: markdown, position: { type: "end" } },
				});

				// データベースの行なら「更新者」の列にも名前を入れる（失敗しても追記は済んでいるので、警告だけ返す）
				const authorRecorded = await recordAuthorOnPage(notion, deps, id, author);
				return ok({
					appended: { page_id: res.id ?? id, chars: markdown.length },
					...(authorRecorded !== undefined ? { author_property_updated: authorRecorded } : {}),
					warnings: res.warnings?.length ? res.warnings : undefined,
				});
			}, author);
		},
	);

	registerUpdateContentTool(server, deps);
}

/** 本文の書き直しを 1 回に送れる件数の上限（API は 100 件まで。確認しやすい量に抑える） */
const MAX_EDITS = 20;
/** 書き直した箇所の抜粋：new_str の前後に付ける文字数と、1 件の上限 */
const EXCERPT_CONTEXT = 60;
const EXCERPT_MAX = 400;

function registerUpdateContentTool(server: McpServer, deps: ToolDeps) {
	server.registerTool(
		"notion_update_content",
		{
			title: "本文の一部を書き直す",
			description:
				"ページ本文の一部を、検索して置き換える方式で書き直す（old_str を探して new_str に置き換える。new_str を空にするとその部分を消す）。" +
				"必ず先に notion_get_page で本文を読み、old_str は改行・記号・Markdown の書式まで本文から正確に写すこと。" +
				"old_str は本文の 1 か所だけに一致する長さにする（前後の文も含めて絞る）。同じ文字列を全部置き換えるときだけ replace_all: true にする。" +
				"子ページ・データベースは消せない。本文全体の置き換えもできない（末尾への追記は notion_append_content）。" +
				"本文に署名は付けない。データベースの行で「更新者」などの列があれば、author が自動で入る。" +
				"実行する前に、変更前（old_str）と変更後（new_str）を並べてユーザーに示し、確認を取ること。" +
				CONFIRM_NOTE,
			inputSchema: z.object({
				page_id: z.string().min(1).describe("ページの ID、または Notion の URL"),
				edits: z
					.array(
						z.object({
							old_str: z
								.string()
								.min(1)
								.describe("置き換える元の文字列。notion_get_page で読んだ本文から、改行・記号・Markdown の書式まで正確に写す"),
							new_str: z.string().describe("置き換え後の文字列（Markdown）。空文字ならその部分を消す。署名は書かない"),
							replace_all: z
								.boolean()
								.default(false)
								.describe("true なら一致する箇所をすべて置き換える。false（既定）で複数に一致するとエラー"),
						}),
					)
					.min(1)
					.max(MAX_EDITS)
					.describe(`書き直しの一覧（1〜${MAX_EDITS} 件）。上から順に適用される`),
				author: z.string().min(1).max(50).describe(AUTHOR_DESCRIPTION),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
		},
		({ page_id, edits, author }) => {
			const id = normalizeId(page_id);
			return runTool(deps, "notion_update_content", id, async (notion) => {
				requireAuthor(author);
				edits.forEach((edit, i) => {
					if (edit.old_str === edit.new_str) {
						throw new ToolInputError(`${i + 1} 件目の old_str と new_str が同じです。変える内容を new_str に入れてください。`);
					}
				});

				let res: any;
				try {
					res = await notion.patch(`/pages/${id}/markdown`, {
						type: "update_content",
						update_content: {
							content_updates: edits.map((edit) => ({
								old_str: edit.old_str,
								new_str: edit.new_str,
								...(edit.replace_all ? { replace_all_matches: true } : {}),
							})),
							// 子ページ・データベースは消さない
							allow_deleting_content: false,
						},
					});
				} catch (error) {
					if (error instanceof NotionError && error.code === "validation_error") {
						throw new ToolInputError(
							"本文を書き直せませんでした。ページは変更していません。よくある原因：" +
								"(1) old_str が本文と一致しない → notion_get_page で本文を読み直し、改行・記号・書式まで正確に写す。" +
								"(2) old_str が複数の箇所に一致する → 前後の文も含めて 1 か所に絞るか、全部置き換えるなら replace_all: true にする。" +
								"(3) 子ページやデータベースを消す変更になっている → その部分を old_str に含めない。" +
								`（Notion の応答: ${error.message}）`,
						);
					}
					throw error;
				}

				const markdown: string = typeof res?.markdown === "string" ? res.markdown : "";
				const authorRecorded = await recordAuthorOnPage(notion, deps, id, author);
				return ok({
					updated: { page_id: res?.id ?? id, edits: edits.length },
					excerpts: edits.map((edit) => excerptAround(markdown, edit.new_str)),
					...(authorRecorded !== undefined ? { author_property_updated: authorRecorded } : {}),
					warnings: res?.warnings?.length ? res.warnings : undefined,
				});
			}, author);
		},
	);
}

/**
 * 書き直した後の本文から、new_str が最初に現れる箇所の前後を抜き出す（本文全体は返さない）。
 * new_str が空、または見つからなければ null。
 */
export function excerptAround(markdown: string, needle: string): string | null {
	if (!needle) return null;
	const at = markdown.indexOf(needle);
	if (at < 0) return null;
	const start = Math.max(0, at - EXCERPT_CONTEXT);
	const end = Math.min(markdown.length, at + needle.length + EXCERPT_CONTEXT);
	let text = markdown.slice(start, end);
	const head = start > 0 ? "…" : "";
	const tail = end < markdown.length ? "…" : "";
	if (head.length + text.length + tail.length > EXCERPT_MAX) {
		return head + text.slice(0, EXCERPT_MAX - head.length - 1) + "…";
	}
	return head + text + tail;
}

/**
 * データベースの行に「更新者」などの列があれば、投稿者名を入れる。
 * 列なし（または設定なし）→ undefined、更新できた → true、失敗 → false。
 * 本文の変更はもう済んでいるので、失敗しても例外は投げない。
 */
export async function recordAuthorOnPage(
	notion: NotionClient,
	deps: ToolDeps,
	pageId: string,
	author: string,
): Promise<boolean | undefined> {
	if (!deps.authorProperty) return undefined;
	try {
		const current = await notion.get(`/pages/${pageId}`);
		const value = authorPropertyValue(deps.authorProperty, current.properties, author);
		if (!value) return undefined;
		await notion.patch(`/pages/${pageId}`, { properties: value });
		return true;
	} catch {
		return false;
	}
}

/**
 * create_page の親がデータソース（またはデータベース）ならそのデータソースを返す。ページなら undefined。
 */
async function findParentDataSource(
	notion: NotionClient,
	parentId: string,
	parentType: "auto" | "page" | "database",
): Promise<any | undefined> {
	if (parentType === "page") return undefined;
	if (parentType === "database") return (await resolveDataSource(notion, parentId)).dataSource;
	try {
		return (await resolveDataSource(notion, parentId)).dataSource;
	} catch (error) {
		if (isNotFoundLike(error)) return undefined; // データベースでもデータソースでもない → ページとして扱う
		throw error;
	}
}
