import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';
import { collectNullEditCategoryPages, nullEditPages, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';

const SITE_LIST = ['zh', 'cm'] as const;
const MAINTENANCE_CATEGORIES = new Set(['尚未清空的已重定向分类', '尚未清空的消歧义分类']);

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
			const roots = [...setting[site] ?? [], ...MAINTENANCE_CATEGORIES];
			const pageIds = await collectNullEditCategoryPages(
				api, roots, depth, { concurrency: 5, log: (message) => console.info(`Site:${site} ${message}`) },
			);
			console.info(`Site:${site} 扫描完成：开始零编辑 ${pageIds.length} 页。`);
			await nullEditPages(api, pageIds, { concurrency: 5, retry: 50, tags: 'Bot' });
		}),
	);
});
