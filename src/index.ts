/**
 * notion-mcp — Gemini や Claude から Notion を読み書きするための MCP サーバー
 *
 * POST /mcp/<PROXY_SECRET> … MCP エンドポイント（Streamable HTTP、ステートレス）
 * それ以外のパス          … 404（理由は書かない）
 * 正しいパスへの POST 以外 … 405
 *
 * MCP の処理は公式 SDK の createMcpHandler に任せる。
 * 2026-07-28 版（initialize なし）と 2025 年版（initialize あり）の両方のクライアントに、同じハンドラで応答する。
 */
import { createMcpHandler, type McpHttpHandler } from "@modelcontextprotocol/server";
import { createServer } from "./server";
import type { ToolDeps } from "./tools/common";

export interface NotionMcpEnv {
	PROXY_SECRET: string;
	NOTION_TOKEN: string;
	/** 投稿者名を入れるデータベースのプロパティ名。既定は「更新者」。空文字にすると入れない */
	AUTHOR_PROPERTY?: string;
}

/** 合言葉の最小の長さ。短い値や空の値のままデプロイされても、URL を推測されないようにする */
export const MIN_SECRET_LENGTH = 16;

export function createApp(deps: Pick<ToolDeps, "fetch" | "sleep"> = {}) {
	// env は Worker の全リクエストで同じなので、ハンドラは最初のリクエストで 1 回だけ作る。
	// シークレットを差し替えると新しい Worker が起動するので、古い値が残ることはない。
	let handler: McpHttpHandler | undefined;
	let handlerToken: string | undefined;

	return {
		async fetch(request: Request, env: NotionMcpEnv): Promise<Response> {
			if (!env.PROXY_SECRET || !env.NOTION_TOKEN) {
				console.error("[notion-mcp] PROXY_SECRET または NOTION_TOKEN が設定されていません");
				return new Response("Not found", { status: 404 });
			}
			if (env.PROXY_SECRET.length < MIN_SECRET_LENGTH) {
				console.error(`[notion-mcp] PROXY_SECRET が短すぎます（${MIN_SECRET_LENGTH} 文字以上にしてください）`);
				return new Response("Not found", { status: 404 });
			}

			const url = new URL(request.url);
			if (!(await isSecretPath(url.pathname, env.PROXY_SECRET))) {
				return new Response("Not found", { status: 404 });
			}
			if (request.method !== "POST") {
				return new Response("Method Not Allowed", { status: 405, headers: { Allow: "POST" } });
			}

			if (!handler || handlerToken !== `${env.NOTION_TOKEN}\n${env.AUTHOR_PROPERTY ?? ""}`) {
				const toolDeps: ToolDeps = {
					notionToken: env.NOTION_TOKEN,
					authorProperty: (env.AUTHOR_PROPERTY ?? "更新者").trim() || undefined,
					...deps,
				};
				handler = createMcpHandler(() => createServer(toolDeps), {
					// 中身（本文やトークン）をログに出さないよう、エラーは種類だけを出す
					onerror: (error) => console.error(`[notion-mcp] MCP エラー: ${error.name}: ${error.message.slice(0, 200)}`),
				});
				handlerToken = `${env.NOTION_TOKEN}\n${env.AUTHOR_PROPERTY ?? ""}`;
			}
			return handler.fetch(request);
		},
	};
}

/**
 * パスが /mcp/<PROXY_SECRET> と一致するかを定数時間で比べる。
 * 長さの違いから合言葉の長さが漏れないよう、両方を SHA-256 にしてから比べる。
 */
export async function isSecretPath(pathname: string, secret: string): Promise<boolean> {
	const prefix = "/mcp/";
	if (!pathname.startsWith(prefix)) return false;
	let given: string;
	try {
		given = decodeURIComponent(pathname.slice(prefix.length));
	} catch {
		return false;
	}
	const encoder = new TextEncoder();
	const [a, b] = await Promise.all([
		crypto.subtle.digest("SHA-256", encoder.encode(given)),
		crypto.subtle.digest("SHA-256", encoder.encode(secret)),
	]);
	const x = new Uint8Array(a);
	const y = new Uint8Array(b);
	let diff = 0;
	for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
	return diff === 0;
}

const app = createApp();

export default {
	fetch(request, env) {
		return app.fetch(request, env);
	},
} satisfies ExportedHandler<NotionMcpEnv>; // シークレットは wrangler types の Env に出ないので、自前の型を使う
