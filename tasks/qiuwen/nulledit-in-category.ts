import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { runNullEditCategoryPass, runResumableNullEditCategory } from '#lib/wiki/nulledit-category-continuation.ts';
import { NULL_EDIT_SUMMARY, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';
import { fetchConfigJson, withBotSummary } from '#qiuwen/lib/bot.ts';

const CONFIG_TITLE = 'User:星海/Bot/nulleditInCategory.json';
const MAINTENANCE_CATEGORIES = new Set([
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

if (import.meta.main) {
	await runTask('qiuwen/nulledit/category', async () => {
		let api: MediaWikiApi | undefined;
		const depth = parseNullEditCategoryDepth(process.env.NULL_EDIT_CATEGORY_DEPTH);
		await runResumableNullEditCategory(['qiuwen'], depth, async () => {
			api = await createAndLogin('qiuwen', 'bot');
			const setting = await fetchConfigJson<NulleditConfig>(api, CONFIG_TITLE, []);
			return { qiuwen: [...resolveConfiguredCategories(setting), ...MAINTENANCE_CATEGORIES] };
		}, async (_site, state, shouldPause) => {
			const loggedInApi = api ?? await createAndLogin('qiuwen', 'bot');
			return runNullEditCategoryPass(loggedInApi, state, depth, {
				summary: withBotSummary(NULL_EDIT_SUMMARY),
				shouldPause,
				log: (message) => console.info(`Site:qiuwen ${message}`),
			});
		});
	});
}
