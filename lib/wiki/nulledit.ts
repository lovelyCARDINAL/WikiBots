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
	shouldPause?: () => boolean;
}

/** Refresh already selected pages without replacing their text or creating pages. */
export async function nullEditPages(
	api: MediaWikiApi,
	pageIds: Iterable<number>,
	{ concurrency = 1, retry, summary = NULL_EDIT_SUMMARY, tags, onFailure, shouldPause }: NullEditOptions = {},
): Promise<number> {
	let attempted = 0;
	await mapLimit([...pageIds], concurrency, async (pageid) => {
		if (shouldPause?.()) {
			return;
		}
		attempted++;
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
	return attempted;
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
	shouldPause?: () => boolean;
}

interface CategoryCursor {
	category: string | number;
	continuation?: MwApiParams;
	done?: boolean;
}

export interface NullEditCategoryScan {
	roots: string[];
	level: number;
	frontier: CategoryCursor[];
	next: CategoryCursor[];
	pageIds: number[];
	progress: { scanned: number; categories: number; pages: number; files: number };
}

const categoryProgress = () => ({ scanned: 0, categories: 0, pages: 0, files: 0 });

export function startNullEditCategoryScan(titles: Iterable<string>): NullEditCategoryScan {
	const roots = [...new Set(Array.from(titles, (title) => Parser.normalizeTitle(title, 14).getTitle()))];
	return { roots, level: 0, frontier: roots.map((category) => ({ category })), next: [], pageIds: [], progress: categoryProgress() };
}

interface Member {
	pageid?: number;
	title?: string;
	ns?: number;
	categoryinfo?: { size?: number };
}

interface CategoryStage {
	roots: ReadonlySet<string>;
	visited: Set<number>;
	depth: number;
	stage: string;
	scan: NullEditCategoryScan;
	log?: CategoryScanOptions['log'];
	shouldPause?: CategoryScanOptions['shouldPause'];
}

function recordCategoryMembers(members: Member[], { roots, visited, depth, scan }: CategoryStage): void {
	const { level, next, progress } = scan;
	for (const { pageid, title, ns, categoryinfo } of members) {
		if (typeof pageid !== 'number' || visited.has(pageid)
			|| title && ns === 14 && roots.has(Parser.normalizeTitle(title, 14).getTitle())) {
			continue;
		}
		visited.add(pageid);
		scan.pageIds.push(pageid);
		if (ns === 14) {
			progress.categories++;
			if (level < depth && categoryinfo?.size !== 0) {
				next.push({ category: pageid });
			}
		} else if (ns === 6) {
			progress.files++;
		} else {
			progress.pages++;
		}
	}
}

async function scanCategoryCursor(api: MediaWikiApi, entry: CategoryCursor, context: CategoryStage): Promise<void> {
	const { scan, depth, log, shouldPause, stage } = context;
	const { level, progress, frontier } = scan;
	if (shouldPause?.()) {
		return;
	}
	const { category } = entry;
	for await (const data of paginate<{ query?: { pages?: Member[] | Record<string, Member> } }>(api, {
		generator: 'categorymembers',
		gcmtype: 'page|file|subcat',
		gcmlimit: 'max',
		...level < depth && { prop: 'categoryinfo' },
		formatversion: 2,
		...typeof category === 'string' ? { gcmtitle: category } : { gcmpageid: category },
	}, { retry: 15 }, entry.continuation)) {
		recordCategoryMembers(Object.values(data.query?.pages ?? {}), context);
		if (data.continue) {
			entry.continuation = data.continue;
			if (shouldPause?.()) {
				return;
			}
		}
	}
	delete entry.continuation;
	entry.done = true;
	progress.scanned++;
	const { scanned, categories, pages, files } = progress;
	if (scanned < frontier.length && scanned % CATEGORY_PROGRESS_INTERVAL === 0) {
		log?.(`${stage}进度：已查 ${scanned}/${frontier.length}，新发现 ${categories + pages + files} 个成员。`);
	}
}

/** Descend by shortest path, saving the exact API cursor for any category whose scan pauses. */
export async function resumeNullEditCategoryScan(
	api: MediaWikiApi,
	scan: NullEditCategoryScan,
	depth: number,
	{ concurrency = 1, log, shouldPause }: CategoryScanOptions = {},
): Promise<boolean> {
	const roots = new Set(scan.roots);
	const visited = new Set(scan.pageIds);
	log?.(`分类零编辑深度 ${depth}，根分类：${scan.roots.join('、')}。`);

	while (scan.frontier.length) {
		const { level, frontier, next, progress } = scan;
		const stage = `分类扫描第 ${level + 1} 轮`;
		const pending = frontier.filter(({ done }) => !done);
		log?.(`${stage}开始：待查 ${pending.length} 个分类。`);
		await mapLimit(pending, concurrency, (entry) => scanCategoryCursor(api, entry, { roots, visited, scan, depth, log, shouldPause, stage }));
		const { scanned, categories, pages, files } = progress;
		if (scanned < frontier.length) {
			log?.(`${stage}暂停：已查 ${scanned}/${frontier.length}，已发现 ${scan.pageIds.length} 个成员。`);
			return false;
		}
		log?.(`${stage}完成：已查 ${scanned}/${frontier.length}，新增分类 ${categories}、页面 ${pages}、文件 ${files}；下一轮 ${next.length} 个分类。`);
		scan.level++;
		scan.frontier = next;
		scan.next = [];
		scan.progress = categoryProgress();
	}
	return true;
}

export async function collectNullEditCategoryPages(
	api: MediaWikiApi,
	titles: Iterable<string>,
	depth: number,
	options: Omit<CategoryScanOptions, 'shouldPause'> = {},
): Promise<number[]> {
	const scan = startNullEditCategoryScan(titles);
	await resumeNullEditCategoryScan(api, scan, depth, options);
	return scan.pageIds;
}
