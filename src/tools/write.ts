/**
 * 書き込み系ツール（readOnlyHint: false。実行前にユーザーの確認が必要）
 *
 * 本文の全置換（replace_content）と完全削除は提供しない。ゴミ箱への移動（in_trash）までにとどめる。
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { normalizeId, type NotionClient } from "../notion";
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
				"本文は変更しない（本文の追記は notion_append_content）。データベースに「更新者」などの列があれば、author が自動で入る。" +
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
				"ページ本文の末尾に Markdown を追記する。既存の本文は変更・削除しない。本文に署名は付けない。" +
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
				let authorRecorded: boolean | undefined;
				if (deps.authorProperty) {
					try {
						const current = await notion.get(`/pages/${id}`);
						const value = authorPropertyValue(deps.authorProperty, current.properties, author);
						if (value) {
							await notion.patch(`/pages/${id}`, { properties: value });
							authorRecorded = true;
						}
					} catch {
						authorRecorded = false;
					}
				}
				return ok({
					appended: { page_id: res.id ?? id, chars: markdown.length },
					...(authorRecorded !== undefined ? { author_property_updated: authorRecorded } : {}),
					warnings: res.warnings?.length ? res.warnings : undefined,
				});
			}, author);
		},
	);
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
