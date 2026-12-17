/**
 * Notion REST API の薄いラッパー
 *
 * - Notion-Version ヘッダーを固定する（NOTION_VERSION）
 * - 429 / 529 のときは Retry-After を読み、短ければ 1 回だけ待って再試行する
 * - 1 回のツール呼び出しで叩く回数に上限を設ける（Workers 無料プランのサブリクエスト上限対策）
 * - エラーは NotionError にまとめ、日本語の説明を付ける
 *
 * @notionhq/client は使わない（理由は CLAUDE.md の「実装時の判断」を参照）。
 */

/** 使う Notion API のバージョン。変えるときは CLAUDE.md の判断メモも直す */
export const NOTION_VERSION = "2026-12-01";

const API_BASE = "https://api.notion.com/v1";

/** 1 回のツール呼び出しで Notion API を呼んでよい回数 */
export const DEFAULT_CALL_BUDGET = 10;

/** これ以下の秒数なら待って再試行する（長いとツール呼び出しがタイムアウトするため） */
const MAX_RETRY_WAIT_SECONDS = 5;

export class NotionError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
		message: string,
		readonly retryAfterSeconds?: number,
	) {
		super(message);
		this.name = "NotionError";
	}

	/** LLM とユーザーに見せる日本語の説明 */
	toUserMessage(): string {
		const detail = this.message ? `\n（Notion の応答: ${this.code}: ${this.message}）` : "";
		switch (this.code) {
			case "object_not_found":
				return (
					"対象のページ・データベースが見つからないか、インテグレーションに接続されていません。" +
					"ID が正しいか確かめ、Notion でそのページ（または親ページ）の「…」→「接続」からインテグレーションを追加してください。" +
					detail
				);
			case "unauthorized":
				return "Notion のトークンが無効です。Worker のシークレット NOTION_TOKEN を確認してください（管理者向け）。" + detail;
			case "restricted_resource":
				return (
					"インテグレーションにこの操作の権限（機能）がありません。" +
					"Notion のインテグレーション設定の「機能」で、必要なもの（コンテンツの読み取り・更新・挿入、コメントの読み取り・挿入）を有効にしてください（管理者向け）。" +
					detail
				);
			case "validation_error":
			case "invalid_json":
			case "invalid_request":
			case "invalid_request_url":
				return "Notion がリクエストの内容を受け付けませんでした。引数を見直してください。" + detail;
			case "conflict_error":
				return "同時に別の更新があり、保存できませんでした。少し待ってからもう一度試してください。" + detail;
			case "rate_limited":
				return (
					`Notion API の回数制限に達しました。${this.retryAfterSeconds ? `${this.retryAfterSeconds} 秒ほど` : "しばらく"}待ってから試してください。` +
					detail
				);
			case "call_budget_exceeded":
			case "network_error":
				return this.message;
			default:
				if (this.status >= 500) {
					return "Notion 側で一時的なエラーが起きました。少し待ってからもう一度試してください。" + detail;
				}
				return "Notion API の呼び出しに失敗しました。" + detail;
		}
	}
}

type Query = Record<string, string | number | boolean | string[] | undefined>;

export interface RequestOptions {
	query?: Query;
	body?: unknown;
}

export interface NotionClientOptions {
	/** テスト用。既定は globalThis.fetch */
	fetch?: typeof fetch;
	/** テスト用。既定は setTimeout で待つ */
	sleep?: (ms: number) => Promise<void>;
	callBudget?: number;
}

/**
 * ツール呼び出し 1 回ごとに作る（呼び出し回数のカウンタを持つため）。
 */
export class NotionClient {
	private calls = 0;
	private readonly fetchImpl: typeof fetch;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly callBudget: number;

	constructor(
		private readonly token: string,
		options: NotionClientOptions = {},
	) {
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
		this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
		this.callBudget = options.callBudget ?? DEFAULT_CALL_BUDGET;
	}

	/** これまでに Notion API を呼んだ回数（再試行も 1 回と数える） */
	get callCount(): number {
		return this.calls;
	}

	get<T = any>(path: string, query?: Query): Promise<T> {
		return this.request<T>("GET", path, { query });
	}

	post<T = any>(path: string, body?: unknown, query?: Query): Promise<T> {
		return this.request<T>("POST", path, { body, query });
	}

	patch<T = any>(path: string, body?: unknown, query?: Query): Promise<T> {
		return this.request<T>("PATCH", path, { body, query });
	}

	async request<T = any>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
		const url = buildUrl(path, options.query);
		const init: RequestInit = {
			method,
			headers: {
				Authorization: `Bearer ${this.token}`,
				"Notion-Version": NOTION_VERSION,
				...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
		};

		for (let attempt = 0; ; attempt++) {
			this.consumeBudget();
			let res: Response;
			try {
				res = await this.fetchImpl(url, init);
			} catch {
				throw new NotionError(0, "network_error", "Notion API に接続できませんでした。少し待ってからもう一度試してください。");
			}
			if (res.ok) {
				// 202（非同期タスク）も本文は JSON
				return (await res.json()) as T;
			}

			const error = await toNotionError(res);
			const retriable = res.status === 429 || res.status === 529;
			const wait = error.retryAfterSeconds ?? 1;
			if (retriable && attempt === 0 && wait <= MAX_RETRY_WAIT_SECONDS) {
				await this.sleep(wait * 1000);
				continue;
			}
			throw error;
		}
	}

	private consumeBudget() {
		if (this.calls >= this.callBudget) {
			throw new NotionError(
				0,
				"call_budget_exceeded",
				`1 回のツール呼び出しで Notion API を呼べる上限（${this.callBudget} 回）に達しました。範囲を絞って、続きはカーソルを使って取得してください。`,
			);
		}
		this.calls++;
	}
}

function buildUrl(path: string, query?: Query): string {
	const url = new URL(API_BASE + path);
	for (const [key, value] of Object.entries(query ?? {})) {
		if (value === undefined) continue;
		if (Array.isArray(value)) {
			for (const v of value) url.searchParams.append(key, v);
		} else {
			url.searchParams.set(key, String(value));
		}
	}
	return url.toString();
}

async function toNotionError(res: Response): Promise<NotionError> {
	let body: any = undefined;
	try {
		body = await res.json();
	} catch {
		// 本文が JSON でない（Cloudflare や Notion の前段のエラーなど）
	}
	const retryAfter = parseRetryAfter(res.headers.get("Retry-After")) ?? numberOrUndefined(body?.additional_data?.retry_after);
	const code = typeof body?.code === "string" ? body.code : res.status === 429 ? "rate_limited" : `http_${res.status}`;
	const message = typeof body?.message === "string" ? body.message : res.statusText;
	return new NotionError(res.status, code, message, retryAfter);
}

function parseRetryAfter(value: string | null): number | undefined {
	if (!value) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return Math.max(0, seconds);
	const date = Date.parse(value);
	if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
	return undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * ID または Notion の URL から ID（ハイフン付き UUID）を取り出す。
 * 例：https://www.notion.so/My-Page-1a2b3c...（32 桁）?v=... → 1a2b3c..-....
 */
export function normalizeId(input: string): string {
	const trimmed = input.trim();
	// URL のときは、クエリやフラグメントを除いたパスの最後の 32 桁を使う
	let target = trimmed;
	try {
		const url = new URL(trimmed);
		target = url.pathname;
	} catch {
		// URL ではない
	}
	const matches = target.match(
		/(?<![0-9a-f])(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-f])/gi,
	);
	if (!matches) return trimmed;
	const hex = matches[matches.length - 1]!.replace(/-/g, "").toLowerCase();
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
