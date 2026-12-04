import type { MediaWikiApi } from 'wiki-saikou';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';

export const NULL_EDIT_SUMMARY = '空编辑以刷新分类表';

interface NullEditOptions {
	concurrency?: number;
	retry?: number;
	skipProtectedPage?: boolean;
	summary?: string;
	tags?: string;
}

/** Refresh already selected pages without replacing their text or creating pages. */
export async function nullEditPages(
	api: MediaWikiApi,
	pageIds: Iterable<number>,
	{ concurrency = 1, retry, skipProtectedPage, summary = NULL_EDIT_SUMMARY, tags }: NullEditOptions = {},
): Promise<void> {
	await mapLimit([...pageIds], concurrency, async (pageid) => {
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			pageid,
			appendtext: '',
			minor: true,
			bot: true,
			nocreate: true,
			summary,
			watchlist: 'nochange',
			...tags === undefined ? {} : { tags },
		}, { retry, noCache: true, skipProtectedPage });
	});
}
