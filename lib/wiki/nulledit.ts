import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';

export const NULL_EDIT_SUMMARY = '空编辑以刷新分类表';

interface NullEditOptions {
	concurrency?: number;
	retry?: number;
	summary?: string;
	tags?: string;
}

/** Refresh already selected pages without replacing their text or creating pages. */
export async function nullEditPages(
	api: MediaWikiApi,
	pageIds: Iterable<number>,
	{ concurrency = 1, retry, summary = NULL_EDIT_SUMMARY, tags }: NullEditOptions = {},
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
		}, { retry });
	});
}

/** Add page and file members from direct subcategories, but never traverse another level. */
export async function collectNullEditCategoryDepthOne(
	api: MediaWikiApi,
	title: string,
	visitedSubcategories = new Set<number>(),
): Promise<number[]> {
	type CategoryMember = { pageid: number; type?: 'page' | 'file' | 'subcat' };
	function members(params: MwApiParams): ReturnType<typeof paginate<{ query?: { categorymembers?: CategoryMember[] } }>> {
		return paginate(api, { list: 'categorymembers', cmlimit: 'max', ...params }, { retry: 15 });
	}
	const pageIds = new Set<number>();
	const subcategories = new Set<number>();

	for await (const data of members({ cmtitle: `Category:${title}`, cmtype: 'page|file|subcat', cmprop: 'ids|type' })) {
		for (const member of data.query?.categorymembers ?? []) {
			pageIds.add(member.pageid);
			if (member.type === 'subcat') {
				subcategories.add(member.pageid);
			}
		}
	}
	for (const cmpageid of subcategories) {
		if (visitedSubcategories.has(cmpageid)) {
			continue;
		}
		visitedSubcategories.add(cmpageid);
		for await (const data of members({ cmpageid, cmtype: 'page|file', cmprop: 'ids' })) {
			for (const member of data.query?.categorymembers ?? []) {
				pageIds.add(member.pageid);
			}
		}
	}
	return [...pageIds];
}
