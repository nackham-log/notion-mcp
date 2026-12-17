/**
 * ツール共通の部品：結果の組み立て、エラーの変換、操作ログ
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { NotionClient, NotionError } from "../notion";
import { PropertyInputError } from "../format";

export interface ToolDeps {
	notionToken: string;
	/** 投稿者名を入れるデータベースのプロパティ名（例：更新者）。空なら入れない */
	authorProperty?: string;
	/** テスト用。Notion API への fetch を差し替える */
	fetch?: typeof fetch;
	/** テスト用。再試行の待ち時間を差し替える */
	sleep?: (ms: number) => Promise<void>;
}

/** ツールの結果テキストの上限（長すぎると LLM の文脈を圧迫する） */
export const MAX_RESULT_CHARS = 40_000;

/** 書き込み系ツールの description の末尾に付ける注意書き（annotations を見ないクライアント向けの保険） */
export const CONFIRM_NOTE =
	"【重要】Notion の内容を変更するツールです。実行する前に、対象と変更内容をユーザーに示して確認を取ってください。";

export class ToolInputError extends Error {}

export function ok(data: unknown): CallToolResult {
	let text = JSON.stringify(data, null, 2);
	if (text.length > MAX_RESULT_CHARS) {
		text = text.slice(0, MAX_RESULT_CHARS) + "\n…（長すぎるため切り詰めました。件数や範囲を減らしてください）";
	}
	return { content: [{ type: "text", text }] };
}

export function fail(message: string): CallToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * ツール本体を包む。
 * - ツール呼び出しごとに NotionClient を作る（API 呼び出し回数の上限を数えるため）
 * - 投稿者名・ツール名・対象 ID・時刻だけをログに出す（本文やトークンは出さない）
 * - 例外を isError: true のツール結果に変える
 */
export async function runTool(
	deps: ToolDeps,
	toolName: string,
	targetId: string | undefined,
	body: (notion: NotionClient) => Promise<CallToolResult>,
	author?: string,
): Promise<CallToolResult> {
	const log = (_tool: string, target: string | undefined, time: string, apiCalls: number, outcome: string) =>
		writeLog(toolName, target, time, apiCalls, outcome, author);
	const notion = new NotionClient(deps.notionToken, { fetch: deps.fetch, sleep: deps.sleep });
	const started = new Date().toISOString();
	try {
		const result = await body(notion);
		log(toolName, targetId, started, notion.callCount, result.isError ? "error" : "ok");
		return result;
	} catch (error) {
		if (error instanceof NotionError) {
			log(toolName, targetId, started, notion.callCount, `notion_${error.status}_${error.code}`);
			return fail(error.toUserMessage());
		}
		if (error instanceof PropertyInputError || error instanceof ToolInputError) {
			log(toolName, targetId, started, notion.callCount, "invalid_input");
			return fail(error.message);
		}
		log(toolName, targetId, started, notion.callCount, "exception");
		console.error(`[notion-mcp] ${toolName} で予期しないエラー: ${error instanceof Error ? error.name : typeof error}`);
		return fail("予期しないエラーが起きました。もう一度試しても直らない場合は管理者に連絡してください。");
	}
}

function writeLog(tool: string, target: string | undefined, time: string, apiCalls: number, outcome: string, author?: string) {
	// 監査用：投稿者名（書き込み系のみ）・ツール名・対象 ID・時刻・結果だけ。本文は出さない
	const who = author ? cleanAuthor(author) || null : undefined;
	console.log(
		JSON.stringify({ event: "tool_call", tool, ...(who !== undefined ? { author: who } : {}), target: target ?? null, time, api_calls: apiCalls, outcome }),
	);
}

/* ------------------------------------------------------------------ */
/* 投稿者の署名                                                        */
/* ------------------------------------------------------------------ */

/** 書き込み系ツールの引数：投稿者名 */
export const AUTHOR_DESCRIPTION =
	"このツールを使っている人の名前（例：nackham Log）。Notion 上の作成者・更新者はすべてボットになるため、" +
	"だれの依頼かを残すのに使う（コメントでは末尾に「— 名前」の署名、データベースの行では「更新者」などの列に入る）。" +
	"名前が分からないときは、推測せずにユーザーに尋ねること。同じ会話で一度聞いた名前は使い回してよい。";

/** 改行や前後の空白を除き、長すぎる名前は切る */
export function cleanAuthor(author: string): string {
	return author.replace(/\s+/g, " ").trim().slice(0, 50);
}

/** 投稿者名を確かめて整える。空なら実行しない */
export function requireAuthor(author: string): string {
	const name = cleanAuthor(author);
	if (!name) throw new ToolInputError("投稿者名（author）が空です。ユーザーに名前を尋ねてから実行してください。");
	return name;
}

/** 署名の行（コメント用） */
export function signature(author: string): string {
	return `— ${requireAuthor(author)}`;
}

/** Markdown の本文の末尾に、空行をはさんで署名を付ける（コメント用） */
export function withSignature(markdown: string | undefined, author: string): string {
	const body = (markdown ?? "").replace(/\s+$/, "");
	return body ? `${body}\n\n${signature(author)}` : signature(author);
}

/**
 * データベースの行に「更新者」などのプロパティがあれば、投稿者名を入れる値を返す。
 * 対応する型はテキストとセレクト（ユーザー型は Notion のユーザー ID が要るので対象外）。
 * properties: ページまたはデータソースの properties（名前 → { type, ... }）
 */
export function authorPropertyValue(
	propertyName: string | undefined,
	properties: Record<string, any> | undefined,
	author: string,
): Record<string, unknown> | undefined {
	if (!propertyName) return undefined;
	const type = properties?.[propertyName]?.type;
	const name = cleanAuthor(author);
	if (!name) return undefined;
	if (type === "rich_text") return { [propertyName]: { rich_text: [{ type: "text", text: { content: name } }] } };
	if (type === "select") return { [propertyName]: { select: { name } } };
	return undefined;
}
