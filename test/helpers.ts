/**
 * テスト用の部品：Notion API のふりをする fetch と、Worker を呼ぶ関数
 */
import { createApp, type NotionMcpEnv } from "../src/index";

export const SECRET = "test-secret-0123456789";
export const env: NotionMcpEnv = { PROXY_SECRET: SECRET, NOTION_TOKEN: "ntn_test" };
export const MCP_URL = `https://notion-mcp.example.workers.dev/mcp/${SECRET}`;

export interface RecordedCall {
	method: string;
	url: URL;
	headers: Headers;
	body: any;
}

type Route = (call: RecordedCall) => Response | Promise<Response> | undefined;

/** Notion API の偽物。routes を上から順に試し、最初に Response を返したものを使う */
export function fakeNotion(routes: Route[]) {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const call: RecordedCall = {
			method: init?.method ?? "GET",
			url,
			headers: new Headers(init?.headers),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		};
		calls.push(call);
		for (const route of routes) {
			const res = await route(call);
			if (res) return res;
		}
		return json({ object: "error", status: 404, code: "object_not_found", message: "Could not find object." }, 404);
	}) as typeof fetch;
	return { fetch: fetchImpl, calls };
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

export function makeApp(notionFetch: typeof fetch) {
	const app = createApp({ fetch: notionFetch, sleep: async () => {} });
	return (request: Request) => app.fetch(request, env);
}

/** 2025 年版（initialize あり）のクライアントのふりをして JSON-RPC を 1 つ送る */
export async function legacyRpc(call: (r: Request) => Promise<Response>, method: string, params: unknown, id = 1) {
	const res = await call(
		new Request(MCP_URL, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				"MCP-Protocol-Version": "2025-06-18",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
		}),
	);
	return res;
}

export async function readRpc(res: Response): Promise<any> {
	const text = await res.text();
	if ((res.headers.get("Content-Type") ?? "").includes("text/event-stream")) {
		const data = text
			.split("\n")
			.filter((l) => l.startsWith("data:"))
			.map((l) => l.slice(5).trim())
			.pop();
		return JSON.parse(data ?? "null");
	}
	return JSON.parse(text);
}
