import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';
import { nullEditPages } from '#lib/wiki/nulledit.ts';

const SITE_LIST = ['zh', 'cm'] as const;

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
	
	await Promise.all(
		SITE_LIST.map(async (site) => {
			const api: MediaWikiApi = site === 'zh' ? zhapi : await createAndLogin(site, 'bot');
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
				switch (title) {
					case '尚未清空的已重定向分类':
					case '尚未清空的消歧义分类':
						return queryPages
							.filter(({ categoryinfo: { size } }) => size === 0)
							.map(({ pageid }) => pageid);
					default:
						return queryPages.map(({ pageid }) => pageid);
				}
			};
			
			const catlist = [...setting[site], '尚未清空的已重定向分类', '尚未清空的消歧义分类'];

			await mapLimit(
				catlist,
				5,
				async (title) => {
					const pagelist = await queryCats(title);

					if (pagelist.length) {
						await nullEditPages(api, pagelist, { concurrency: 5, retry: 50, tags: 'Bot' });
					} else {
						console.log(`Site:${site} Category:${title} is empty.`);
					}
				},
			);
		}),
	);
});
