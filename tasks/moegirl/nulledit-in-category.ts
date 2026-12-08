import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';
import { runNullEditCategoryPass, runResumableNullEditCategory } from '#lib/wiki/nulledit-category-continuation.ts';
import { parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';

const MAINTENANCE_CATEGORIES = ['尚未清空的已重定向分类', '尚未清空的消歧义分类'];

await runTask('nulledit/category', async () => {
	let zhapi: MediaWikiApi | undefined;
	const depth = parseNullEditCategoryDepth(process.env.NULL_EDIT_CATEGORY_DEPTH);

	await runResumableNullEditCategory(['zh', 'cm'], depth, async () => {
		zhapi = await createAndLogin('zh', 'bot');
		const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await zhapi.post<MwPageContentResponse>({
			prop: 'revisions',
			titles: 'User:星海子/BotConfig/nulleditInCategory.json',
			rvprop: 'content',
		}, { retry: 15 });
		const setting = JSON.parse(content || '{}') as Record<'zh' | 'cm', string[]>;
		return {
			zh: [...setting.zh ?? [], ...MAINTENANCE_CATEGORIES],
			cm: [...setting.cm ?? [], ...MAINTENANCE_CATEGORIES],
		};
	}, async (site, state, shouldPause) => {
		if (site === 'qiuwen') {
			throw new Error('萌娘百科任务不能处理求闻站点');
		}
		const api = site === 'zh' && zhapi ? zhapi : await createAndLogin(site, 'bot');
		return runNullEditCategoryPass(api, state, depth, {
			concurrency: 5, tags: 'Bot', shouldPause, log: (message) => console.info(`Site:${site} ${message}`),
		});
	});
});
