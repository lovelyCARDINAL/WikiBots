import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';
import { collectEmptyMaintenanceSubcategories, collectNullEditCategoryPages, nullEditPages, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';

const SITE_LIST = ['zh', 'cm'] as const;
const BUILTIN_EMPTY_CHECK_CATEGORIES = new Set(['尚未清空的已重定向分类', '尚未清空的消歧义分类']);

await runTask('nulledit/category', async () => {
	const zhapi = await createAndLogin('zh', 'bot');

	const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await zhapi.post<MwPageContentResponse>({
		prop: 'revisions',
		titles: 'User:星海子/BotConfig/nulleditInCategory.json',
		rvprop: 'content',
	}, {
		retry: 15,
	});
	const setting = JSON.parse(content || '{}') as Record<'zh' | 'cm', string[]>;
	const depth = parseNullEditCategoryDepth(process.env.NULL_EDIT_CATEGORY_DEPTH);
	
	await Promise.all(
		SITE_LIST.map(async (site) => {
			const api: MediaWikiApi = site === 'zh' ? zhapi : await createAndLogin(site, 'bot');
			const attemptedPageIds = new Set<number>();
			const queryCats = async (title: string): Promise<number[]> => {
				const { data: { query } } = await api.post<{
					query?: { pages: Array<{ pageid: number; categoryinfo: { size: number } }> };
				}>({
					prop: 'categoryinfo',
					generator: 'categorymembers',
					gcmtitle: `Category:${title}`,
					gcmprop: 'ids|title',
					gcmtype: 'subcat|page|file',
					gcmlimit: 'max',
				}, {
					retry: 15,
				});
				if (!query) {
					return [];
				}
				const queryPages = query.pages;
				return queryPages
					.filter(({ categoryinfo }) => !BUILTIN_EMPTY_CHECK_CATEGORIES.has(title) || categoryinfo?.size === 0)
					.map(({ pageid }) => pageid);
			};
			
			const configured = setting[site];

			if (depth > 0) {
				const roots = configured.filter((title) => !BUILTIN_EMPTY_CHECK_CATEGORIES.has(title));
				const expandedPages = await collectNullEditCategoryPages(api, roots, depth);
				for (const id of expandedPages) {
					attemptedPageIds.add(id);
				}
				// Let a built-in empty-category check retry an overlapping failed refresh,
				// but keep successful and protected pages excluded.
				await nullEditPages(api, expandedPages, {
					concurrency: 5, retry: 50, tags: 'Bot', onFailure: (id) => {
						attemptedPageIds.delete(id);
					},
				});
				const empty = await collectEmptyMaintenanceSubcategories(api, BUILTIN_EMPTY_CHECK_CATEGORIES, depth);
				console.info(`Site:${site} 维护分类深度 ${depth}：找到 ${empty.length} 个空子分类。`);
				await nullEditPages(api, empty.filter((id) => !attemptedPageIds.has(id)), {
					concurrency: 5, retry: 50, tags: 'Bot',
				});
				return;
			}

			const catlist = [...configured, ...BUILTIN_EMPTY_CHECK_CATEGORIES];
			await mapLimit(catlist, 5, async (title) => {
				const pageIds = await queryCats(title);
				if (!pageIds.length) {
					console.log(`Site:${site} Category:${title} 没有符合零编辑条件的页面。`);
					return;
				}
				await nullEditPages(api, pageIds, { concurrency: 5, retry: 50, tags: 'Bot' });
			});
		}),
	);
});
