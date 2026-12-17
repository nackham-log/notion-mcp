/**
 * Notion の生 JSON を、LLM が読みやすい小さな形に整える関数と、
 * LLM が渡した簡単な値を Notion のプロパティ形式に直す関数。
 */

/* ------------------------------------------------------------------ */
/* 読み取り：Notion → 簡単な形                                         */
/* ------------------------------------------------------------------ */

export function plainText(richText: unknown): string {
	if (!Array.isArray(richText)) return "";
	return richText.map((t: any) => (typeof t?.plain_text === "string" ? t.plain_text : "")).join("");
}

/** ページ・データソース・データベースのタイトル */
export function titleOf(obj: any): string {
	if (!obj) return "";
	if (Array.isArray(obj.title)) return plainText(obj.title);
	const props = obj.properties ?? {};
	for (const prop of Object.values<any>(props)) {
		if (prop?.type === "title") return plainText(prop.title);
	}
	return "";
}

export function parentOf(parent: any): Record<string, string> | undefined {
	if (!parent?.type) return undefined;
	const type = parent.type as string;
	const value = parent[type];
	return { type, ...(typeof value === "string" ? { id: value } : {}) };
}

function personName(user: any): string | null {
	if (!user) return null;
	// 2026-12-01 から名前のない人は name が null になる。メールにフォールバックする
	return user.name ?? user.person?.email ?? user.id ?? null;
}

/** プロパティの値 1 つを簡単な値にする */
export function simplifyPropertyValue(prop: any): unknown {
	if (!prop || typeof prop !== "object") return prop;
	const type = prop.type as string;
	const v = prop[type];
	switch (type) {
		case "title":
		case "rich_text":
			return plainText(v);
		case "number":
		case "checkbox":
		case "url":
		case "email":
		case "phone_number":
		case "created_time":
		case "last_edited_time":
			return v ?? null;
		case "select":
		case "status":
			return v?.name ?? null;
		case "multi_select":
			return Array.isArray(v) ? v.map((o: any) => o?.name) : [];
		case "date":
			return v ? (v.end ? { start: v.start, end: v.end } : v.start) : null;
		case "people":
			return Array.isArray(v) ? v.map(personName) : [];
		case "created_by":
		case "last_edited_by":
			return personName(v);
		case "files":
			return Array.isArray(v) ? v.map((f: any) => f?.name ?? f?.external?.url ?? f?.file?.url) : [];
		case "relation":
			return Array.isArray(v) ? v.map((r: any) => r?.id) : [];
		case "formula":
			return v ? (v[v.type] ?? null) : null;
		case "rollup":
			if (!v) return null;
			if (v.type === "array") return Array.isArray(v.array) ? v.array.map(simplifyPropertyValue) : [];
			return v[v.type] ?? null;
		case "unique_id":
			return v ? (v.prefix ? `${v.prefix}-${v.number}` : v.number) : null;
		case "verification":
			return v?.state ?? null;
		default:
			// button など、値を持たない・未知の型
			return v === undefined ? null : v;
	}
}

export function simplifyProperties(properties: any): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [name, prop] of Object.entries<any>(properties ?? {})) {
		if (prop?.type === "button") continue;
		out[name] = simplifyPropertyValue(prop);
	}
	return out;
}

export function summarizePage(page: any) {
	return {
		object: "page",
		id: page.id,
		title: titleOf(page),
		url: page.url,
		parent: parentOf(page.parent),
		in_trash: page.in_trash ?? undefined,
		created_time: page.created_time,
		last_edited_time: page.last_edited_time,
		properties: simplifyProperties(page.properties),
	};
}

/** 検索結果 1 件（ページ・データソース） */
export function summarizeSearchResult(item: any) {
	return {
		object: item.object,
		id: item.id,
		title: titleOf(item),
		url: item.url,
		parent: parentOf(item.parent),
		last_edited_time: item.last_edited_time,
	};
}

/** データソースのプロパティ定義を簡単な形にする */
export function summarizeSchema(properties: any) {
	const out: Record<string, unknown> = {};
	for (const [name, def] of Object.entries<any>(properties ?? {})) {
		const type = def?.type as string;
		const entry: Record<string, unknown> = { type };
		const detail = def?.[type];
		if (type === "select" || type === "multi_select") {
			entry.options = (detail?.options ?? []).map((o: any) => o.name);
		} else if (type === "status") {
			entry.options = (detail?.options ?? []).map((o: any) => o.name);
			entry.groups = (detail?.groups ?? []).map((g: any) => g.name);
		} else if (type === "relation") {
			entry.data_source_id = detail?.data_source_id;
		} else if (type === "number" && detail?.format) {
			entry.format = detail.format;
		} else if (type === "formula" && detail?.expression) {
			entry.expression = detail.expression;
		}
		out[name] = entry;
	}
	return out;
}

/** ブロック 1 つを簡単な形にする */
export function summarizeBlock(block: any) {
	const type = block.type as string;
	const data = block[type] ?? {};
	const out: Record<string, unknown> = {
		id: block.id,
		type,
		has_children: block.has_children,
	};
	if (Array.isArray(data.rich_text)) out.text = plainText(data.rich_text);
	if (type === "to_do") out.checked = data.checked;
	if (type === "code") out.language = data.language;
	if (type === "child_page" || type === "child_database") out.title = data.title;
	if (type === "image" || type === "file" || type === "pdf" || type === "video") {
		out.url = data.external?.url ?? data.file?.url;
		if (Array.isArray(data.caption)) out.caption = plainText(data.caption);
	}
	if (type === "bookmark" || type === "embed" || type === "link_preview") out.url = data.url;
	if (type === "equation") out.expression = data.expression;
	if (type === "table_row") out.cells = (data.cells ?? []).map(plainText);
	if (type === "link_to_page") out.target = data[data.type];
	return out;
}

/* ------------------------------------------------------------------ */
/* 書き込み：簡単な値 → Notion のプロパティ                            */
/* ------------------------------------------------------------------ */

/** Notion の rich text は 1 要素 2000 文字までなので分割する */
export function toRichText(text: string) {
	const chunks: { type: "text"; text: { content: string } }[] = [];
	for (let i = 0; i < text.length; i += 2000) {
		chunks.push({ type: "text", text: { content: text.slice(i, i + 2000) } });
	}
	return chunks.length ? chunks : [{ type: "text" as const, text: { content: "" } }];
}

export class PropertyInputError extends Error {}

function asArray(value: unknown): unknown[] {
	if (value === null || value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

function asString(value: unknown): string {
	return value === null || value === undefined ? "" : String(value);
}

/**
 * 簡単な値を、プロパティの型に合わせて Notion の形に直す。
 * 値がすでに Notion の形（{ "<type>": ... }）なら、そのまま使う。
 */
export function toPropertyValue(name: string, type: string, value: unknown): unknown {
	if (value && typeof value === "object" && !Array.isArray(value) && type in (value as object)) {
		return value; // Notion 形式のまま渡された
	}
	switch (type) {
		case "title":
			return { title: toRichText(asString(value)) };
		case "rich_text":
			return { rich_text: toRichText(asString(value)) };
		case "number": {
			if (value === null || value === "") return { number: null };
			const n = Number(value);
			if (!Number.isFinite(n)) throw new PropertyInputError(`「${name}」は数値で指定してください。`);
			return { number: n };
		}
		case "checkbox":
			return { checkbox: value === true || value === "true" || value === 1 };
		case "select":
			return { select: value === null || value === "" ? null : { name: asString(value) } };
		case "status":
			return { status: value === null || value === "" ? null : { name: asString(value) } };
		case "multi_select":
			return { multi_select: asArray(value).map((v) => ({ name: asString(v) })) };
		case "date": {
			if (value === null || value === "") return { date: null };
			if (typeof value === "string") return { date: { start: value } };
			const d = value as { start?: string; end?: string; time_zone?: string };
			if (!d.start) throw new PropertyInputError(`「${name}」の日付は "2026-12-17" か { "start": ..., "end": ... } で指定してください。`);
			return { date: { start: d.start, end: d.end ?? null, ...(d.time_zone ? { time_zone: d.time_zone } : {}) } };
		}
		case "url":
			return { url: value === "" ? null : (value ?? null) };
		case "email":
			return { email: value === "" ? null : (value ?? null) };
		case "phone_number":
			return { phone_number: value === "" ? null : (value ?? null) };
		case "people":
			return { people: asArray(value).map((id) => ({ object: "user", id: asString(id) })) };
		case "relation":
			return { relation: asArray(value).map((id) => ({ id: asString(id) })) };
		default:
			throw new PropertyInputError(
				`「${name}」（${type} 型）はこのツールでは簡単な値で書き込めません。Notion API のプロパティ形式（{ "${type}": ... }）で指定してください。`,
			);
	}
}

/**
 * properties（名前 → 簡単な値）を、スキーマ（名前 → 型）に合わせて変換する。
 * スキーマにない名前はエラーにする（打ち間違いで新しい列が作られないように）。
 */
export function toNotionProperties(input: Record<string, unknown>, schema: Record<string, string>) {
	const out: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(input)) {
		const type = schema[name];
		if (!type) {
			throw new PropertyInputError(
				`プロパティ「${name}」が見つかりません。使えるプロパティ: ${Object.keys(schema).join("、") || "（なし）"}`,
			);
		}
		out[name] = toPropertyValue(name, type, value);
	}
	return out;
}

/** スキーマ（API の properties）から 名前 → 型 の表を作る */
export function schemaTypes(properties: any): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [name, def] of Object.entries<any>(properties ?? {})) {
		if (def?.type) out[name] = def.type;
	}
	return out;
}
