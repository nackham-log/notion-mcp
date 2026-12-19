/**
 * Worker 全体のテスト（パスの検査、2 世代のクライアント、各ツール）
 * Notion API は偽物（fakeNotion）に差し替えるので、実際の Notion には接続しない。
 */
import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { isSecretPath } from "../src/index";
import { NOTION_VERSION } from "../src/notion";
import { fakeNotion, json, legacyRpc, makeApp, MCP_URL, readRpc, SECRET, type RecordedCall } from "./helpers";

const PAGE_ID = "11111111-2222-3333-4444-555555555555";
const DB_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DS_ID = "99999999-8888-7777-6666-555555555555";

const page = {
	object: "page",
	id: PAGE_ID,
	url: "https://www.notion.so/Test-11111111222233334444555555555555",
	parent: { type: "page_id", page_id: "00000000-0000-0000-0000-000000000000" },
	created_time: "2026-12-01T00:00:00.000Z",
	last_edited_time: "2026-12-02T00:00:00.000Z",
	in_trash: false,
	properties: {
		名前: { id: "title", type: "title", title: [{ plain_text: "テストページ" }] },
		ステータス: { id: "st", type: "status", status: { name: "進行中" } },
		タグ: { id: "tg", type: "multi_select", multi_select: [{ name: "A" }, { name: "B" }] },
		期限: { id: "dl", type: "date", date: { start: "2026-12-24", end: null } },
		担当: { id: "pp", type: "people", people: [{ id: "u1", name: null, person: { email: "a@example.com" } }] },
	},
};

const dataSource = {
	object: "data_source",
	id: DS_ID,
	title: [{ plain_text: "タスク" }],
	parent: { type: "database_id", database_id: DB_ID },
	properties: {
		名前: { id: "title", type: "title", title: {} },
		ステータス: { id: "st", type: "status", status: { options: [{ name: "未着手" }, { name: "完了" }], groups: [{ name: "To-do" }] } },
		タグ: { id: "tg", type: "multi_select", multi_select: { options: [{ name: "A" }] } },
		期限: { id: "dl", type: "date", date: {} },
		見積: { id: "est", type: "number", number: { format: "number" } },
		更新者: { id: "upd", type: "rich_text", rich_text: {} },
	},
};

const database = {
	object: "database",
	id: DB_ID,
	title: [{ plain_text: "タスク DB" }],
	url: "https://www.notion.so/db",
	data_sources: [{ id: DS_ID, name: "タスク" }],
};

/** よく使う Notion API の応答 */
function standardRoutes(extra: ((c: RecordedCall) => Response | undefined)[] = []) {
	return fakeNotion([
		...extra,
		(c) => (c.method === "GET" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(page) : undefined),
		(c) =>
			c.method === "GET" && c.url.pathname === `/v1/pages/${PAGE_ID}/markdown`
				? json({ object: "page_markdown", id: PAGE_ID, markdown: "# 見出し\n" + "あ".repeat(2500), truncated: false, unknown_block_ids: [] })
				: undefined,
		(c) => (c.method === "GET" && c.url.pathname === `/v1/data_sources/${DS_ID}` ? json(dataSource) : undefined),
		(c) => (c.method === "GET" && c.url.pathname === `/v1/databases/${DB_ID}` ? json(database) : undefined),
	]);
}

async function connect(call: (r: Request) => Promise<Response>, era: "modern" | "legacy") {
	const transport = new StreamableHTTPClientTransport(new URL(MCP_URL), {
		fetch: ((input: RequestInfo | URL, init?: RequestInit) => call(new Request(input, init))) as typeof fetch,
	});
	const client = new Client(
		{ name: "test-client", version: "1.0.0" },
		era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
	);
	await client.connect(transport);
	return client;
}

function textOf(result: any): string {
	return result.content.map((c: any) => c.text).join("\n");
}

describe("入口（パスとメソッド）", () => {
	it("合言葉の比較", async () => {
		expect(await isSecretPath(`/mcp/${SECRET}`, SECRET)).toBe(true);
		expect(await isSecretPath(`/mcp/${SECRET}x`, SECRET)).toBe(false);
		expect(await isSecretPath(`/mcp/`, SECRET)).toBe(false);
		expect(await isSecretPath(`/mcp`, SECRET)).toBe(false);
		expect(await isSecretPath(`/other/${SECRET}`, SECRET)).toBe(false);
		expect(await isSecretPath(`/mcp/%E0%A4%A`, SECRET)).toBe(false);
	});

	it("違うパスは 404、GET は 405", async () => {
		const call = makeApp(fakeNotion([]).fetch);
		for (const path of ["/", "/mcp", "/mcp/", "/mcp/wrong", `/mcp/${SECRET}/extra`]) {
			const res = await call(new Request(`https://x.workers.dev${path}`, { method: "POST", body: "{}" }));
			expect(res.status, path).toBe(404);
			expect(await res.text()).toBe("Not found");
		}
		const get = await call(new Request(MCP_URL));
		expect(get.status).toBe(405);
	});

	it("シークレットが未設定なら 404", async () => {
		const { createApp } = await import("../src/index");
		const app = createApp();
		const res = await app.fetch(new Request(MCP_URL, { method: "POST", body: "{}" }), { PROXY_SECRET: "", NOTION_TOKEN: "" });
		expect(res.status).toBe(404);
	});

	it("合言葉が短すぎると、一致していても 404", async () => {
		const { createApp } = await import("../src/index");
		const app = createApp();
		const short = "short";
		const res = await app.fetch(new Request(`https://x.workers.dev/mcp/${short}`, { method: "POST", body: "{}" }), {
			PROXY_SECRET: short,
			NOTION_TOKEN: "ntn_test",
		});
		expect(res.status).toBe(404);
	});
});

describe("2025 年版クライアント（initialize あり）", () => {
	it("initialize・通知・tools/list に応答する", async () => {
		const call = makeApp(fakeNotion([]).fetch);
		const init = await legacyRpc(call, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "gemini-like", version: "1" },
		});
		expect(init.status).toBe(200);
		const initBody = await readRpc(init);
		expect(initBody.result.serverInfo.name).toBe("notion-mcp");
		expect(initBody.result.protocolVersion).toBe("2025-06-18");

		const notified = await call(
			new Request(MCP_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
				body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			}),
		);
		expect(notified.status).toBe(202);

		const list = await readRpc(await legacyRpc(call, "tools/list", {}, 2));
		expect(list.result.tools).toHaveLength(11);
	});

	it("SDK の 2025 年版クライアントでツールを呼べる", async () => {
		const notion = standardRoutes();
		const client = await connect(makeApp(notion.fetch), "legacy");
		const result = await client.callTool({ name: "notion_get_page", arguments: { page_id: PAGE_ID, include_content: false } });
		expect(result.isError).toBeFalsy();
		expect(textOf(result)).toContain("テストページ");
	});
});

describe("2026-07-28 版クライアント", () => {
	it("ツールが決まった順番で並び、annotations が付いている", async () => {
		const client = await connect(makeApp(fakeNotion([]).fetch), "modern");
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toEqual([
			"notion_search",
			"notion_get_page",
			"notion_get_blocks",
			"notion_get_database",
			"notion_query_database",
			"notion_get_comments",
			"notion_create_page",
			"notion_update_page",
			"notion_append_content",
			"notion_update_content",
			"notion_add_comment",
		]);
		for (const tool of tools) {
			const write = ["notion_create_page", "notion_update_page", "notion_append_content", "notion_update_content", "notion_add_comment"].includes(
				tool.name,
			);
			expect(tool.annotations?.readOnlyHint, tool.name).toBe(!write);
			if (write) expect(tool.description).toContain("確認");
		}
		expect(tools.find((t) => t.name === "notion_update_page")?.annotations?.destructiveHint).toBe(true);
		expect(tools.find((t) => t.name === "notion_update_content")?.annotations).toMatchObject({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: false,
		});
	});

	it("notion_search：Notion-Version と認証ヘッダーを付け、結果を整形する", async () => {
		const notion = fakeNotion([
			(c) =>
				c.url.pathname === "/v1/search"
					? json({
							results: [{ ...page, properties: { 名前: page.properties.名前 } }, dataSource],
							has_more: true,
							next_cursor: "cur2",
						})
					: undefined,
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({ name: "notion_search", arguments: { query: "テスト", type: "page", limit: 5 } });
		const data = JSON.parse(textOf(result));
		expect(data.results[0]).toMatchObject({ object: "page", id: PAGE_ID, title: "テストページ" });
		expect(data.results[1]).toMatchObject({ object: "data_source", title: "タスク" });
		expect(data.next_cursor).toBe("cur2");

		const req = notion.calls[0]!;
		expect(req.headers.get("Notion-Version")).toBe(NOTION_VERSION);
		expect(req.headers.get("Authorization")).toBe("Bearer ntn_test");
		expect(req.body).toMatchObject({ query: "テスト", filter: { property: "object", value: "page" }, page_size: 5 });
	});

	it("notion_get_page：URL を受け付け、本文を区切って返す", async () => {
		const notion = standardRoutes();
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({
			name: "notion_get_page",
			arguments: { page_id: "https://www.notion.so/My-Page-11111111222233334444555555555555?pvs=4", max_chars: 1000 },
		});
		const data = JSON.parse(textOf(result));
		expect(data.page.properties).toEqual({
			名前: "テストページ",
			ステータス: "進行中",
			タグ: ["A", "B"],
			期限: "2026-12-24",
			担当: ["a@example.com"],
		});
		expect(data.content.markdown).toHaveLength(1000);
		expect(data.content.next_offset).toBe(1000);
		expect(data.content.total_chars).toBe(2506);
	});

	it("notion_query_database：データベース ID からデータソースを引き、全プロパティを要求する", async () => {
		const notion = standardRoutes([
			(c) =>
				c.method === "POST" && c.url.pathname === `/v1/data_sources/${DS_ID}/query`
					? json({ results: [page], has_more: false, next_cursor: null })
					: undefined,
			// データベース ID をデータソースとして引くと 404
			(c) => (c.url.pathname === `/v1/data_sources/${DB_ID}` ? json({ code: "object_not_found", message: "nf" }, 404) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const filter = { property: "ステータス", status: { group_equals: "To-do" } };
		const result = await client.callTool({ name: "notion_query_database", arguments: { database_id: DB_ID, filter } });
		expect(result.isError).toBeFalsy();
		const data = JSON.parse(textOf(result));
		expect(data.rows[0].properties.ステータス).toBe("進行中");

		const paths = notion.calls.map((c) => `${c.method} ${c.url.pathname}`);
		expect(paths).toEqual([
			`GET /v1/data_sources/${DB_ID}`,
			`GET /v1/databases/${DB_ID}`,
			`GET /v1/data_sources/${DS_ID}`,
			`POST /v1/data_sources/${DS_ID}/query`,
		]);
		const query = notion.calls[3]!;
		expect(query.url.searchParams.getAll("filter_properties")).toEqual(["title", "st", "tg", "dl", "est", "upd"]);
		expect(query.body.filter).toEqual(filter);
	});

	it("notion_get_database：データソースのスキーマを返す", async () => {
		const notion = standardRoutes();
		const client = await connect(makeApp(notion.fetch), "modern");
		const data = JSON.parse(textOf(await client.callTool({ name: "notion_get_database", arguments: { database_id: DB_ID } })));
		expect(data.database.title).toBe("タスク DB");
		expect(data.data_sources[0].properties.ステータス).toEqual({ type: "status", options: ["未着手", "完了"], groups: ["To-do"] });
	});

	it("notion_create_page：データソースの行として、簡単な値をプロパティ形式に直す", async () => {
		const notion = standardRoutes([
			(c) => (c.method === "POST" && c.url.pathname === "/v1/pages" ? json({ ...page, id: "new-id" }) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({
			name: "notion_create_page",
			arguments: {
				parent_id: DS_ID,
				title: "新しいタスク",
				markdown: "## メモ\n本文",
				properties: { ステータス: "未着手", タグ: ["A"], 期限: "2026-12-31", 見積: "3" },
				author: "nackham Log",
			},
		});
		expect(result.isError).toBeFalsy();
		const create = notion.calls.find((c) => c.method === "POST")!;
		expect(create.body).toEqual({
			parent: { type: "data_source_id", data_source_id: DS_ID },
			properties: {
				名前: { title: [{ type: "text", text: { content: "新しいタスク" } }] },
				ステータス: { status: { name: "未着手" } },
				タグ: { multi_select: [{ name: "A" }] },
				期限: { date: { start: "2026-12-31" } },
				見積: { number: 3 },
				更新者: { rich_text: [{ type: "text", text: { content: "nackham Log" } }] },
			},
			markdown: "## メモ\n本文",
		});
	});

	it("notion_create_page：親がページならページの子として作る", async () => {
		const notion = fakeNotion([
			(c) => (c.method === "POST" && c.url.pathname === "/v1/pages" ? json(page) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		await client.callTool({ name: "notion_create_page", arguments: { parent_id: PAGE_ID, title: "子ページ", author: "nackham Log" } });
		const create = notion.calls.find((c) => c.method === "POST")!;
		expect(create.body.parent).toEqual({ type: "page_id", page_id: PAGE_ID });
		expect(create.body.properties.title.title[0].text.content).toBe("子ページ");
		expect(create.body.markdown).toBeUndefined();
	});

	it("notion_create_page：存在しないプロパティ名はエラー", async () => {
		const client = await connect(makeApp(standardRoutes().fetch), "modern");
		const result = await client.callTool({
			name: "notion_create_page",
			arguments: { parent_id: DS_ID, title: "x", properties: { 存在しない: "a" }, author: "nackham Log" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("存在しない");
	});

	it("notion_update_page：ゴミ箱へ移動（通常のページなので更新者は入れない）", async () => {
		const notion = standardRoutes([
			(c) => (c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json({ ...page, in_trash: true }) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const data = JSON.parse(
			textOf(await client.callTool({ name: "notion_update_page", arguments: { page_id: PAGE_ID, in_trash: true, author: "nackham Log" } })),
		);
		expect(data.updated.in_trash).toBe(true);
		expect(notion.calls.map((c) => c.method)).toEqual(["GET", "PATCH"]);
		expect(notion.calls[1]!.body).toEqual({ in_trash: true });
	});

	it("notion_update_page：データベースの行なら「更新者」に名前を入れる（明示した値は優先）", async () => {
		const row = { ...page, properties: { ...page.properties, 更新者: { id: "upd", type: "rich_text", rich_text: [] } } };
		const notion = fakeNotion([
			(c) => (c.method === "GET" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(row) : undefined),
			(c) => (c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(row) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		await client.callTool({ name: "notion_update_page", arguments: { page_id: PAGE_ID, properties: { ステータス: "完了" }, author: "nackham Log" } });
		expect(notion.calls[1]!.body.properties).toEqual({
			ステータス: { status: { name: "完了" } },
			更新者: { rich_text: [{ type: "text", text: { content: "nackham Log" } }] },
		});

		await client.callTool({ name: "notion_update_page", arguments: { page_id: PAGE_ID, properties: { 更新者: "別の人" }, author: "nackham Log" } });
		expect(notion.calls[3]!.body.properties.更新者.rich_text[0].text.content).toBe("別の人");
	});

	it("notion_append_content：本文に署名を付けずに末尾へ追記する", async () => {
		const notion = standardRoutes([
			(c) =>
				c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}/markdown`
					? json({ object: "page_markdown", id: PAGE_ID, markdown: "...", truncated: false, unknown_block_ids: [] })
					: undefined,
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({ name: "notion_append_content", arguments: { page_id: PAGE_ID, markdown: "- 追記", author: "nackham Log" } });
		expect(result.isError).toBeFalsy();
		expect(notion.calls[0]!.body).toEqual({
			type: "insert_content",
			insert_content: { content: "- 追記", position: { type: "end" } },
		});
		// 通常のページ（更新者の列なし）なので、プロパティは更新しない
		expect(notion.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
	});

	it("notion_append_content：データベースの行なら「更新者」も更新する", async () => {
		const row = { ...page, properties: { ...page.properties, 更新者: { id: "upd", type: "select", select: null } } };
		const notion = fakeNotion([
			(c) => (c.method === "PATCH" && c.url.pathname.endsWith("/markdown") ? json({ id: PAGE_ID, markdown: "" }) : undefined),
			(c) => (c.method === "GET" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(row) : undefined),
			(c) => (c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(row) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const data = JSON.parse(
			textOf(await client.callTool({ name: "notion_append_content", arguments: { page_id: PAGE_ID, markdown: "x", author: "nackham Log" } })),
		);
		expect(data.author_property_updated).toBe(true);
		expect(notion.calls[2]!.body).toEqual({ properties: { 更新者: { select: { name: "nackham Log" } } } });
	});

	it("notion_update_content：検索置換の形で送り、書き直した箇所の抜粋だけを返す", async () => {
		const after = "# 見出し\n" + "前置き".repeat(30) + "\n新しい一文です。\n" + "あ".repeat(100) + "\n完了 / 完了\n";
		const notion = standardRoutes([
			(c) =>
				c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}/markdown`
					? json({ object: "page_markdown", id: PAGE_ID, markdown: after, truncated: false, unknown_block_ids: [] })
					: undefined,
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({
			name: "notion_update_content",
			arguments: {
				page_id: PAGE_ID,
				edits: [
					{ old_str: "古い一文です。", new_str: "新しい一文です。" },
					{ old_str: "\n消す段落\n", new_str: "" },
					{ old_str: "未着手", new_str: "完了", replace_all: true },
				],
				author: "nackham Log",
			},
		});
		expect(result.isError).toBeFalsy();
		expect(notion.calls[0]!.body).toEqual({
			type: "update_content",
			update_content: {
				content_updates: [
					{ old_str: "古い一文です。", new_str: "新しい一文です。" },
					{ old_str: "\n消す段落\n", new_str: "" },
					{ old_str: "未着手", new_str: "完了", replace_all_matches: true },
				],
				allow_deleting_content: false,
			},
		});
		const data = JSON.parse(textOf(result));
		expect(data.updated).toEqual({ page_id: PAGE_ID, edits: 3 });
		expect(data.excerpts).toHaveLength(3);
		expect(data.excerpts[0]).toContain("新しい一文です。");
		expect(data.excerpts[0].startsWith("…")).toBe(true);
		expect(data.excerpts[0].endsWith("…")).toBe(true);
		expect(data.excerpts[1]).toBeNull();
		expect(data.excerpts[2]).toContain("完了");
		expect(data.markdown).toBeUndefined();
		expect(textOf(result)).not.toContain("前置き".repeat(30));
		// 通常のページ（更新者の列なし）なので、PATCH は本文の 1 回だけ
		expect(notion.calls.filter((c) => c.method === "PATCH")).toHaveLength(1);
	});

	it("notion_update_content：Notion が validation_error を返したら、読み直しを促すエラーにする", async () => {
		const notion = fakeNotion([
			(c) =>
				c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}/markdown`
					? json({ object: "error", status: 400, code: "validation_error", message: "old_str matched 2 times." }, 400)
					: undefined,
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({
			name: "notion_update_content",
			arguments: { page_id: PAGE_ID, edits: [{ old_str: "a", new_str: "b" }], author: "nackham Log" },
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("ページは変更していません");
		expect(textOf(result)).toContain("notion_get_page");
		expect(textOf(result)).toContain("old_str matched 2 times.");
		expect(notion.calls).toHaveLength(1);
	});

	it("notion_update_content：old_str と new_str が同じ・edits が空・old_str が空なら API を呼ばない", async () => {
		const notion = fakeNotion([]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const same = await client.callTool({
			name: "notion_update_content",
			arguments: { page_id: PAGE_ID, edits: [{ old_str: "x", new_str: "y" }, { old_str: "a", new_str: "a" }], author: "nackham Log" },
		});
		expect(same.isError).toBe(true);
		expect(textOf(same)).toContain("2 件目の old_str と new_str が同じです");
		for (const edits of [[], [{ old_str: "", new_str: "b" }]]) {
			const result = await client.callTool({ name: "notion_update_content", arguments: { page_id: PAGE_ID, edits, author: "nackham Log" } });
			expect(result.isError).toBe(true);
		}
		expect(notion.calls).toHaveLength(0);
	});

	it("notion_update_content：データベースの行なら「更新者」を更新し、warnings を返す", async () => {
		const row = { ...page, properties: { ...page.properties, 更新者: { id: "upd", type: "rich_text", rich_text: [] } } };
		const warnings = [{ code: "no_match", message: "content_updates[1].old_str did not match" }];
		const notion = fakeNotion([
			(c) =>
				c.method === "PATCH" && c.url.pathname.endsWith("/markdown")
					? json({ object: "page_markdown", id: PAGE_ID, markdown: "直した文", truncated: false, unknown_block_ids: [], warnings })
					: undefined,
			(c) => (c.method === "GET" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(row) : undefined),
			(c) => (c.method === "PATCH" && c.url.pathname === `/v1/pages/${PAGE_ID}` ? json(row) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const data = JSON.parse(
			textOf(
				await client.callTool({
					name: "notion_update_content",
					arguments: {
						page_id: PAGE_ID,
						edits: [
							{ old_str: "直す文", new_str: "直した文" },
							{ old_str: "ない文", new_str: "x" },
						],
						author: "nackham Log",
					},
				}),
			),
		);
		expect(data.author_property_updated).toBe(true);
		expect(data.warnings).toEqual(warnings);
		expect(data.excerpts).toEqual(["直した文", null]);
		expect(notion.calls[2]!.body).toEqual({ properties: { 更新者: { rich_text: [{ type: "text", text: { content: "nackham Log" } }] } } });
	});
});

describe("コメント", () => {
	const comment = (id: string, discussion: string, text: string, name: string) => ({
		object: "comment",
		id,
		discussion_id: discussion,
		parent: { type: "page_id", page_id: PAGE_ID },
		created_time: "2026-12-17T00:00:00.000Z",
		created_by: { object: "user", id: "u1" },
		rich_text: [{ plain_text: text }],
		display_name: { type: "user", resolved_name: name },
	});

	it("notion_get_comments：スレッドごとにまとめ、続きのページも読む", async () => {
		const notion = fakeNotion([
			(c) => {
				if (c.url.pathname !== "/v1/comments") return undefined;
				return c.url.searchParams.get("start_cursor") === "p2"
					? json({ results: [comment("c3", "d1", "返信その2", "メンバーB")], has_more: false, next_cursor: null })
					: json({
							results: [comment("c1", "d1", "最初のコメント", "nackham Log"), comment("c2", "d2", "別の話題", "メンバーB")],
							has_more: true,
							next_cursor: "p2",
						});
			},
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const data = JSON.parse(textOf(await client.callTool({ name: "notion_get_comments", arguments: { id: PAGE_ID } })));
		expect(notion.calls[0]!.url.searchParams.get("block_id")).toBe(PAGE_ID);
		expect(data.total_comments).toBe(3);
		expect(data.discussions).toHaveLength(2);
		expect(data.discussions[0].discussion_id).toBe("d1");
		expect(data.discussions[0].comments.map((c: any) => c.text)).toEqual(["最初のコメント", "返信その2"]);
		expect(data.discussions[0].comments[0].author).toBe("nackham Log");
		expect(data.has_more).toBe(false);
	});

	it("notion_add_comment：本文の末尾に「— 投稿者名」を付ける（コメントとスレッドへの返信）", async () => {
		const notion = fakeNotion([
			(c) =>
				c.method === "POST" && c.url.pathname === "/v1/comments"
					? json(comment("new", c.body.discussion_id ?? "d9", "x", "Notion MCP"))
					: undefined,
		]);
		const client = await connect(makeApp(notion.fetch), "modern");

		const r1 = await client.callTool({
			name: "notion_add_comment",
			arguments: { page_id: PAGE_ID, text: "**確認**お願いします\n", author: " nackham Log " },
		});
		expect(r1.isError).toBeFalsy();
		expect(notion.calls[0]!.body).toEqual({ parent: { page_id: PAGE_ID }, markdown: "**確認**お願いします\n\n— nackham Log" });

		await client.callTool({ name: "notion_add_comment", arguments: { discussion_id: "d1", text: "了解です", author: "メンバーB" } });
		expect(notion.calls[1]!.body).toEqual({ discussion_id: "d1", markdown: "了解です\n\n— メンバーB" });
	});

	it("投稿者名がないと書き込まない", async () => {
		const notion = fakeNotion([]);
		const client = await connect(makeApp(notion.fetch), "modern");
		for (const [name, args] of [
			["notion_add_comment", { page_id: PAGE_ID, text: "x" }],
			["notion_append_content", { page_id: PAGE_ID, markdown: "x" }],
			["notion_create_page", { parent_id: PAGE_ID, parent_type: "page", title: "x" }],
			["notion_update_page", { page_id: PAGE_ID, in_trash: true }],
			["notion_append_content", { page_id: PAGE_ID, markdown: "x", author: " " }],
			["notion_add_comment", { page_id: PAGE_ID, text: "x", author: "  " }],
			["notion_update_content", { page_id: PAGE_ID, edits: [{ old_str: "a", new_str: "b" }] }],
			["notion_update_content", { page_id: PAGE_ID, edits: [{ old_str: "a", new_str: "b" }], author: " " }],
		] as const) {
			const result = await client.callTool({ name, arguments: args });
			expect(result.isError, name).toBe(true);
		}
		expect(notion.calls).toHaveLength(0);
	});

	it("notion_add_comment：page_id と discussion_id の両方・どちらもなしはエラー", async () => {
		const notion = fakeNotion([]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const both = await client.callTool({ name: "notion_add_comment", arguments: { page_id: PAGE_ID, discussion_id: "d1", text: "x", author: "nackham Log" } });
		const none = await client.callTool({ name: "notion_add_comment", arguments: { text: "x", author: "nackham Log" } });
		expect(both.isError).toBe(true);
		expect(none.isError).toBe(true);
		expect(notion.calls).toHaveLength(0);
	});

	it("コメント機能がないときは、機能を有効にする案内を返す", async () => {
		const notion = fakeNotion([
			(c) =>
				c.url.pathname === "/v1/comments"
					? json({ code: "restricted_resource", message: "Insufficient permissions for this endpoint." }, 403)
					: undefined,
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({ name: "notion_get_comments", arguments: { id: PAGE_ID } });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("コメントの読み取り");
	});
});

describe("エラーとレート制限", () => {
	it("共有されていないページは、接続の手順を日本語で返す", async () => {
		const client = await connect(makeApp(fakeNotion([]).fetch), "modern");
		const result = await client.callTool({ name: "notion_get_page", arguments: { page_id: PAGE_ID } });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("「接続」");
	});

	it("429 は Retry-After が短ければ 1 回だけ再試行する", async () => {
		let count = 0;
		const notion = fakeNotion([
			(c) => {
				if (c.url.pathname !== "/v1/search") return undefined;
				count++;
				return count === 1
					? json({ code: "rate_limited", message: "slow down" }, 429, { "Retry-After": "1" })
					: json({ results: [], has_more: false, next_cursor: null });
			},
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({ name: "notion_search", arguments: {} });
		expect(result.isError).toBeFalsy();
		expect(count).toBe(2);
	});

	it("429 で Retry-After が長ければエラーにする", async () => {
		const notion = fakeNotion([
			(c) => (c.url.pathname === "/v1/search" ? json({ code: "rate_limited", message: "slow" }, 429, { "Retry-After": "60" }) : undefined),
		]);
		const client = await connect(makeApp(notion.fetch), "modern");
		const result = await client.callTool({ name: "notion_search", arguments: {} });
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("60 秒");
		expect(notion.calls).toHaveLength(1);
	});

	it("ログにトークン・合言葉・本文を出さない", async () => {
		const logs: string[] = [];
		const original = { log: console.log, error: console.error };
		console.log = (...args: unknown[]) => logs.push(args.join(" "));
		console.error = (...args: unknown[]) => logs.push(args.join(" "));
		try {
			const client = await connect(makeApp(standardRoutes().fetch), "modern");
			await client.callTool({ name: "notion_get_page", arguments: { page_id: PAGE_ID } });
			await client.callTool({ name: "notion_append_content", arguments: { page_id: PAGE_ID, markdown: "秘密の本文", author: "秘密の名前" } });
		} finally {
			console.log = original.log;
			console.error = original.error;
		}
		const all = logs.join("\n");
		expect(all).toContain('"tool":"notion_get_page"');
		expect(all).not.toContain("ntn_test");
		expect(all).not.toContain(SECRET);
		expect(all).not.toContain("秘密の本文");
		expect(all).toContain('"author":"秘密の名前"'); // 投稿者名はログに残す
		expect(all).not.toContain("見出し");
	});
});
