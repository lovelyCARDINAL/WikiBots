import type { FexiosFinalContext, MediaWikiApi, MwApiParams, MwApiResponse } from 'wiki-saikou';
import type { MediaWikiQueryData } from './retry.ts';

/**
 * Paginate through a MediaWiki API query while preserving all `data.continue` tokens.
 */
async function* paginate<T = MediaWikiQueryData>(
	api: MediaWikiApi,
	params: MwApiParams,
	options: Parameters<MediaWikiApi['post']>[1] = { retry: 25 },
): AsyncGenerator<MwApiResponse<T>> {
	let cont: MwApiParams | null = {};
	while (cont) {
		const res: FexiosFinalContext<MwApiResponse<T>> = await api.post<T>({ ...params, ...cont }, options);
		yield res.data;
		cont = res.data?.continue ?? null;
	}
}

export default paginate;
