import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';

type ListedPage = { pageid: number; title: string };

async function readList<T>(
	api: MediaWikiApi,
	list: 'categorymembers' | 'allpages',
	params: MwApiParams,
	isItem: (item: unknown) => item is T,
): Promise<T[]> {
	const result: T[] = [];
	for await (const data of paginate<{ query?: Record<string, unknown> }>(api, { list, ...params }, { retry: 15 })) {
		const items = data.query?.[list];
		if (data.warnings !== undefined) {
			throw new Error(`${list} 查询返回警告，未更新报告。`);
		}
		// List modules may omit the whole query when a search has no results.
		const { batchcomplete } = data as { batchcomplete?: unknown };
		if (data.query === undefined && !data.continue && (batchcomplete === true || batchcomplete === '')) {
			continue;
		}
		if (!Array.isArray(items) || !items.every(isItem)) {
			throw new Error(`${list} 查询未返回完整的候选列表，未更新报告。`);
		}
		result.push(...items);
	}
	return result;
}

function isObjectLike(item: unknown): item is object {
	return item !== null && typeof item === 'object';
}

function hasTitle(item: unknown): item is { title: string } {
	if (!isObjectLike(item) || !('title' in item)) {
		return false;
	}
	return typeof item.title === 'string' && item.title.length > 0;
}

function hasPageId(item: unknown): item is { pageid: number } {
	if (!isObjectLike(item) || !('pageid' in item)) {
		return false;
	}
	return typeof item.pageid === 'number' && Number.isSafeInteger(item.pageid) && item.pageid > 0;
}

function isListedPage(item: unknown): item is ListedPage {
	return hasTitle(item) && hasPageId(item);
}

export async function discoverVtuberReportPages(api: MediaWikiApi): Promise<number[]> {
	const categories = await readList(api, 'categorymembers', {
		cmtitle: 'Category:各语言虚拟UP主',
		cmtype: 'subcat',
		cmlimit: 'max',
	}, hasTitle);
	const titles = [...new Set([...categories.map(({ title }) => title), 'Category:虚拟UP主'])];
	const members = await mapLimit(titles, 5, (cmtitle) => readList(api, 'categorymembers', {
		cmtitle,
		cmprop: 'ids',
		cmnamespace: '0',
		cmtype: 'page',
		cmlimit: 'max',
	}, hasPageId));
	return [...new Set(members.flat().map(({ pageid }) => pageid))];
}

export async function discoverShortReportPages(api: MediaWikiApi, namespaces: string[]): Promise<ListedPage[]> {
	const pages = await mapLimit(namespaces, 5, (apnamespace) => readList(api, 'allpages', {
		apnamespace,
		apmaxsize: '15',
		aplimit: 'max',
	}, isListedPage));
	const seen = new Set<number>();
	return pages.flat().filter(({ pageid }) => {
		if (seen.has(pageid)) {
			return false;
		}
		seen.add(pageid);
		return true;
	});
}
