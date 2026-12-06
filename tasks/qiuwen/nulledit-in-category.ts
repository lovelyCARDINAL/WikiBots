import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { collectEmptyMaintenanceSubcategories, collectNullEditCategoryPages, NULL_EDIT_SUMMARY, nullEditPages, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';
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
		const configured = resolveConfiguredCategories(setting);
		const depth = parseNullEditCategoryDepth(process.env.NULL_EDIT_CATEGORY_DEPTH);
		if (depth > 0) {
			const expandedPages = await collectNullEditCategoryPages(
				api, configured.filter((title) => !BUILTIN_EMPTY_CHECK_CATEGORIES.has(title)), depth,
			);
			const empty = await collectEmptyMaintenanceSubcategories(api, BUILTIN_EMPTY_CHECK_CATEGORIES, depth);
			console.info(`Site:qiuwen 维护分类深度 ${depth}：找到 ${empty.length} 个空子分类。`);
			await nullEditPages(api, new Set([...expandedPages, ...empty]), {
				retry: 50,
				summary: withBotSummary(NULL_EDIT_SUMMARY),
			});
			return;
		}

		const catlist = [...new Set([...configured, ...BUILTIN_EMPTY_CHECK_CATEGORIES])];
		const categories = await mapLimit(catlist, 1, async (title) => {
			const pageIds = await queryCategoryPageIds(api, title);
			if (!pageIds.length) {
				console.log(`Site:qiuwen Category:${title} 没有符合零编辑条件的页面。`);
			}
			return pageIds;
		});

		await nullEditPages(api, new Set(categories.flat()), {
			retry: 50,
			summary: withBotSummary(NULL_EDIT_SUMMARY),
		});
	});
}
