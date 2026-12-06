import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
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

const CATEGORY_PROGRESS_INTERVAL = 25;

interface CategoryScanOptions {
	concurrency?: number;
	log?: (message: string) => void;
}

/** Refresh all members of the configured roots, then descend into subcategories up to the requested depth. */
export async function collectNullEditCategoryPages(
	api: MediaWikiApi,
	titles: Iterable<string>,
	depth: number,
	{ concurrency = 1, log }: CategoryScanOptions = {},
): Promise<number[]> {
	interface Member {
		pageid?: number;
		title?: string;
		ns?: number;
		categoryinfo?: { size?: number };
	}
	const roots = new Set(Array.from(titles, (title) => Parser.normalizeTitle(title, 14).title));
	const visited = new Set<number>();
	let frontier: MwApiParams[] = [...roots].map((gcmtitle) => ({ gcmtitle }));
	log?.(`分类零编辑深度 ${depth}，根分类：${[...roots].join('、')}。`);

	for (let level = 0; level <= depth && frontier.length; level++) {
		const current = frontier;
		const next: MwApiParams[] = [];
		frontier = next;
		let scanned = 0;
		let categories = 0;
		let pages = 0;
		let files = 0;
		const stage = `分类扫描第 ${level + 1} 轮`;
		log?.(`${stage}开始：待查 ${current.length} 个分类。`);
		await mapLimit(current, concurrency, async (params) => {
			for await (const data of paginate<{ query?: { pages?: Member[] | Record<string, Member> } }>(api, {
				generator: 'categorymembers',
				gcmtype: 'page|file|subcat',
				gcmlimit: 'max',
				...level < depth && { prop: 'categoryinfo' },
				formatversion: 2,
				...params,
			}, { retry: 15 })) {
				for (const { pageid, title, ns, categoryinfo } of Object.values(data.query?.pages ?? {})) {
					if (typeof pageid !== 'number' || visited.has(pageid)
						|| title && ns === 14 && roots.has(Parser.normalizeTitle(title, 14).title)) {
						continue;
					}
					visited.add(pageid);
					if (ns === 14) {
						categories++;
						if (level < depth && categoryinfo?.size !== 0) {
							next.push({ gcmpageid: pageid });
						}
					} else if (ns === 6) {
						files++;
					} else {
						pages++;
					}
				}
			}
			scanned++;
			if (scanned < current.length && scanned % CATEGORY_PROGRESS_INTERVAL === 0) {
				log?.(`${stage}进度：已查 ${scanned}/${current.length}，新发现 ${categories + pages + files} 个成员。`);
			}
		});
		log?.(`${stage}完成：已查 ${scanned}/${current.length}，新增分类 ${categories}、页面 ${pages}、文件 ${files}；下一轮 ${next.length} 个分类。`);
	}

	return [...visited];
}
