import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { collectNullEditCategoryDepthOne, NULL_EDIT_SUMMARY, nullEditPages } from '#lib/wiki/nulledit.ts';
import { fetchConfigJson, withBotSummary } from '#qiuwen/lib/bot.ts';

const CONFIG_TITLE = 'User:星海/Bot/nulleditInCategory.json';
const BUILTIN_EMPTY_CHECK_CATEGORIES = new Set([
	'尚未清空的已重定向分类',
	'尚未清空的已重定向分類',
]);

type NulleditConfig = string[] | { qiuwen?: string[] };

function resolveConfiguredCategories(config: NulleditConfig): string[] {
	if (Array.isArray(config)) {
		return config.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
	}
	if (config && typeof config === 'object' && Array.isArray(config.qiuwen)) {
		return config.qiuwen.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
	}
	return [];
}

async function queryCategoryPageIds(api: MediaWikiApi, title: string): Promise<number[]> {
	const pageids = new Set<number>();
	const requireEmpty = BUILTIN_EMPTY_CHECK_CATEGORIES.has(title);

	for await (const data of paginate<{
		query?: { pages?: Record<string, { pageid?: number; categoryinfo?: { size: number } }> };
	}>(api, {
		prop: 'categoryinfo',
		generator: 'categorymembers',
		gcmtitle: `Category:${title}`,
		gcmprop: 'ids|title',
		gcmtype: 'subcat|page|file',
		gcmlimit: 'max',
	}, { retry: 15 })) {
		for (const page of Object.values(data?.query?.pages ?? {})) {
			if (typeof page.pageid !== 'number') {
				continue;
			}
			if (!requireEmpty || page.categoryinfo?.size === 0) {
				pageids.add(page.pageid);
			}
		}
	}

	return [...pageids];
}

if (import.meta.main) {
	await runTask('qiuwen/nulledit/category', async () => {
		const api = await createAndLogin('qiuwen', 'bot');
		const setting = await fetchConfigJson<NulleditConfig>(api, CONFIG_TITLE, []);
		const catlist = [...new Set([...resolveConfiguredCategories(setting), ...BUILTIN_EMPTY_CHECK_CATEGORIES])];

		const includeSubcategories = process.env.NULL_EDIT_CATEGORY_DEPTH === '1';
		const visitedSubcategories = new Set<number>();
		const categories = await mapLimit(catlist, 1, async (title) => {
			const pageIds = await (includeSubcategories && !BUILTIN_EMPTY_CHECK_CATEGORIES.has(title)
				? collectNullEditCategoryDepthOne(api, title, visitedSubcategories) : queryCategoryPageIds(api, title));
			if (!pageIds.length) {
				console.log(`Site:qiuwen Category:${title} is empty.`);
			}
			return pageIds;
		});

		await nullEditPages(api, new Set(categories.flat()), {
			retry: 50,
			summary: withBotSummary(NULL_EDIT_SUMMARY),
		});
	});
}
