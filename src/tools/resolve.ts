/**
 * データベース ID とデータソース ID の解決
 *
 * Notion-Version 2025-09-03 以降、データベース（入れ物）とデータソース（行と列を持つ表）は別物で、ID も違う。
 * ユーザーはどちらの ID（または URL）を渡してくるか分からないので、両方を試す。
 */
import { NotionClient, NotionError } from "../notion";
import { titleOf } from "../format";
import { ToolInputError } from "./common";

export interface ResolvedDataSource {
	dataSource: any;
	/** 渡された ID がデータベース ID だったときのデータベース */
	database?: any;
}

/**
 * ID からデータソースを 1 つ取得する。
 * - データソース ID なら GET /v1/data_sources/{id}（1 回）
 * - データベース ID なら GET /v1/databases/{id} → データソースが 1 つならそれを取得（計 3 回）
 *   複数あるときはどれを使うか選んでもらう
 */
export async function resolveDataSource(notion: NotionClient, id: string): Promise<ResolvedDataSource> {
	try {
		const dataSource = await notion.get(`/data_sources/${id}`);
		return { dataSource };
	} catch (error) {
		if (!isNotFoundLike(error)) throw error;
	}

	const database = await notion.get(`/databases/${id}`);
	const sources: any[] = database.data_sources ?? [];
	if (sources.length === 0) {
		throw new ToolInputError("このデータベースにはデータソースがありません。");
	}
	if (sources.length > 1) {
		const list = sources.map((s) => `- ${s.name ?? "(無題)"}: ${s.id}`).join("\n");
		throw new ToolInputError(
			`データベース「${titleOf(database)}」には複数のデータソースがあります。次のどれかの ID を指定してください。\n${list}`,
		);
	}
	const dataSource = await notion.get(`/data_sources/${sources[0].id}`);
	return { dataSource, database };
}

/** 「その種類のオブジェクトではない」ときに返るエラーかどうか */
export function isNotFoundLike(error: unknown): boolean {
	return (
		error instanceof NotionError &&
		(error.code === "object_not_found" || (error.status === 400 && error.code === "validation_error"))
	);
}
