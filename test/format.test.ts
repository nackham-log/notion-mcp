import { describe, expect, it } from "vitest";
import { normalizeId, NotionClient, NotionError } from "../src/notion";
import { simplifyPropertyValue, toPropertyValue, toRichText } from "../src/format";

describe("normalizeId", () => {
	it("ハイフンなし・あり・URL から ID を取り出す", () => {
		const id = "1a2b3c4d-5e6f-7a8b-9c0d-1e2f3a4b5c6d";
		expect(normalizeId("1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d")).toBe(id);
		expect(normalizeId(id)).toBe(id);
		expect(normalizeId("https://www.notion.so/team/Page-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d?v=ffffffffffffffffffffffffffffffff")).toBe(id);
		// タイトルの末尾が 16 進の文字（Cafe など）でも ID を取り違えない
		expect(normalizeId("https://www.notion.so/Cafe-1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d")).toBe(id);
		expect(normalizeId("not-an-id")).toBe("not-an-id");
	});
});

describe("プロパティの変換", () => {
	it("読み取り：主な型を簡単な値にする", () => {
		expect(simplifyPropertyValue({ type: "checkbox", checkbox: true })).toBe(true);
		expect(simplifyPropertyValue({ type: "date", date: { start: "2026-01-01", end: "2026-01-03" } })).toEqual({
			start: "2026-01-01",
			end: "2026-01-03",
		});
		expect(simplifyPropertyValue({ type: "formula", formula: { type: "number", number: 4 } })).toBe(4);
		expect(simplifyPropertyValue({ type: "unique_id", unique_id: { prefix: "T", number: 12 } })).toBe("T-12");
		expect(simplifyPropertyValue({ type: "relation", relation: [{ id: "x" }] })).toEqual(["x"]);
	});

	it("書き込み：簡単な値と Notion 形式の両方を受け付ける", () => {
		expect(toPropertyValue("完了", "checkbox", true)).toEqual({ checkbox: true });
		expect(toPropertyValue("期限", "date", { start: "2026-01-01", end: "2026-01-02" })).toEqual({
			date: { start: "2026-01-01", end: "2026-01-02" },
		});
		expect(toPropertyValue("状態", "select", { select: { name: "A" } })).toEqual({ select: { name: "A" } });
		expect(() => toPropertyValue("数", "number", "abc")).toThrow("数値");
		expect(() => toPropertyValue("式", "formula", 1)).toThrow("formula");
	});

	it("2000 文字を超えるテキストは分割する", () => {
		const chunks = toRichText("あ".repeat(4500));
		expect(chunks.map((c) => c.text.content.length)).toEqual([2000, 2000, 500]);
	});
});

describe("NotionClient", () => {
	it("1 回のツール呼び出しで呼べる回数に上限がある", async () => {
		const client = new NotionClient("t", {
			fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
			callBudget: 2,
		});
		await client.get("/a");
		await client.get("/b");
		await expect(client.get("/c")).rejects.toBeInstanceOf(NotionError);
	});

	it("本文の additional_data.retry_after も読む", async () => {
		let waited = 0;
		let n = 0;
		const client = new NotionClient("t", {
			fetch: (async () =>
				++n === 1
					? new Response(JSON.stringify({ code: "rate_limited", message: "x", additional_data: { retry_after: 2 } }), { status: 529 })
					: new Response("{}", { status: 200 })) as typeof fetch,
			sleep: async (ms) => {
				waited = ms;
			},
		});
		await client.get("/a");
		expect(waited).toBe(2000);
	});
});
