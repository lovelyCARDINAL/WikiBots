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
	onFailure?: (pageid: number) => void;
}

/** Refresh already selected pages without replacing their text or creating pages. */
export async function nullEditPages(
	api: MediaWikiApi,
	pageIds: Iterable<number>,
	{ concurrency = 1, retry, summary = NULL_EDIT_SUMMARY, tags, onFailure }: NullEditOptions = {},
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
		}, { retry, ...onFailure && { onFailure: () => onFailure(pageid) } });
	});
}

export function parseNullEditCategoryDepth(value: string | undefined): number {
	if (value === undefined || value === '') {
		return 0;
	}
	if (!/^[0-5]$/u.test(value)) {
		throw new Error('nulledit_depth must be an integer from 0 to 5');
	}
	return Number(value);
}

/** Traverse all configured roots in breadth-first order so shared children are queried at the shortest depth. */
export async function collectNullEditCategoryPages(
	api: MediaWikiApi,
	titles: readonly string[],
	depth: number,
): Promise<number[]> {
	type CategoryMember = { pageid: number; type: 'page' | 'file' | 'subcat' };
	interface CategoryData {
		query?: {
			categorymembers?: CategoryMember[];
			pages?: Record<string, { pageid?: number }> | Array<{ pageid?: number }>;
		};
	}
	const pageIds = new Set<number>();
	const visited = new Set<number>();

	async function collect(params: MwApiParams, isRoot: boolean, expand: boolean, next: Set<number>): Promise<void> {
		for await (const data of paginate<CategoryData>(api, {
			list: 'categorymembers',
			cmlimit: 'max',
			cmprop: 'ids|type',
			cmtype: isRoot || expand ? 'page|file|subcat' : 'page|file',
			...params,
		}, { retry: 15 })) {
			for (const { pageid } of Object.values(data.query?.pages ?? {})) {
				if (typeof pageid === 'number') {
					visited.add(pageid);
				}
			}
			for (const { pageid, type } of data.query?.categorymembers ?? []) {
				if (isRoot || type !== 'subcat') {
					pageIds.add(pageid);
				}
				if (type === 'subcat' && expand && !visited.has(pageid)) {
					next.add(pageid);
				}
			}
		}
	}

	let frontier = new Set<number>();
	for (const title of new Set(titles)) {
		const cmtitle = `Category:${title}`;
		// Resolve the root ID in the same request so a backlink cannot requeue it.
		await collect({ cmtitle, titles: cmtitle, prop: 'info' }, true, depth > 0, frontier);
	}
	for (let level = 1; level <= depth && frontier.size; level++) {
		const next = new Set<number>();
		for (const cmpageid of frontier) {
			if (!visited.has(cmpageid)) {
				visited.add(cmpageid);
				await collect({ cmpageid }, false, level < depth, next);
			}
		}
		frontier = next;
	}
	return [...pageIds];
}

/** Find empty subcategories under maintenance roots without refreshing their ordinary pages or files. */
export async function collectEmptyMaintenanceSubcategories(
	api: MediaWikiApi,
	titles: Iterable<string>,
	depth: number,
): Promise<number[]> {
	type Category = { pageid?: number; title?: string; categoryinfo?: { size?: number; subcats?: number } };
	const roots = new Set(titles);
	const visited = new Set<number>();
	const empty = new Set<number>();
	let frontier: MwApiParams[] = [...roots].map((title) => ({ gcmtitle: `Category:${title}` }));

	for (let level = 0; level <= depth && frontier.length; level++) {
		const next: MwApiParams[] = [];
		for (const params of frontier) {
			for await (const data of paginate<{ query?: { pages?: Category[] | Record<string, Category> } }>(api, {
				generator: 'categorymembers',
				gcmtype: 'subcat',
				gcmlimit: 'max',
				prop: 'categoryinfo',
				formatversion: 2,
				...params,
			}, { retry: 15 })) {
				for (const { pageid, title, categoryinfo } of Object.values(data.query?.pages ?? {})) {
					if (typeof pageid !== 'number' || visited.has(pageid)) {
						continue;
					}
					visited.add(pageid);
					if (title && roots.has(title.replace(/^(?:Category|分类|分類):/iu, ''))) {
						continue;
					}
					if (categoryinfo?.size === 0) {
						empty.add(pageid);
					} else if (level < depth && categoryinfo?.subcats !== 0) {
						next.push({ gcmpageid: pageid });
					}
				}
			}
		}
		frontier = next;
	}

	return [...empty];
}
