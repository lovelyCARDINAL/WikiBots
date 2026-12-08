import type { FexiosFinalContext, MediaWikiApi, MwApiParams, MwApiResponse } from 'wiki-saikou';
import { READ_MAX_ATTEMPTS } from './mediaWikiApi.ts';
import type { MediaWikiQueryData } from './retry.ts';

/**
 * Paginate through a MediaWiki API query while preserving all `data.continue` tokens.
 */
async function* paginate<T = MediaWikiQueryData>(
	api: MediaWikiApi,
	params: MwApiParams,
	options: Parameters<MediaWikiApi['post']>[1] = { retry: READ_MAX_ATTEMPTS },
	initial: MwApiParams = {},
): AsyncGenerator<MwApiResponse<T>> {
	let cont: MwApiParams | null = initial;
	const key = (params: MwApiParams) => JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)));
	const seen = new Set([key(initial)]);
	while (cont) {
		const res: FexiosFinalContext<MwApiResponse<T>> = await api.post<T>({ ...params, ...cont }, options);
		if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
			throw new Error('Invalid MediaWiki pagination response');
		}
		const next = res.data.continue ?? null;
		if (next) {
			const token = key(next);
			if (seen.has(token)) {
				throw new Error(`Repeated continuation for ${String(params.list ?? params.generator ?? params.prop ?? 'query')}`);
			}
			seen.add(token);
		}
		yield res.data;
		cont = next;
	}
}

export default paginate;

export async function fetchPaginatedPages<T>(
	api: MediaWikiApi,
	params: MwApiParams,
	options: Parameters<MediaWikiApi['post']>[1],
): Promise<T[]> {
	const pages: T[] = [];
	for await (const data of paginate<{ query?: { pages?: Record<string, T> | T[] } }>(api, params, options)) {
		for (const page of Object.values(data.query?.pages ?? {})) {
			pages.push(page);
		}
	}
	return pages;
}
