import process from 'node:process';
import { createAndLogin } from '#lib/api/createApi.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { collectNullEditCategoryPages, NULL_EDIT_SUMMARY, nullEditPages, parseNullEditCategoryDepth } from '#lib/wiki/nulledit.ts';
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
		const api = await createAndLogin('qiuwen', 'bot');
		const setting = await fetchConfigJson<NulleditConfig>(api, CONFIG_TITLE, []);
		const configured = resolveConfiguredCategories(setting);
		const depth = parseNullEditCategoryDepth(process.env.NULL_EDIT_CATEGORY_DEPTH);
		const pageIds = await collectNullEditCategoryPages(
			api, [...configured, ...MAINTENANCE_CATEGORIES], depth, { log: (message) => console.info(`Site:qiuwen ${message}`) },
		);
		console.info(`Site:qiuwen 扫描完成：开始零编辑 ${pageIds.length} 页。`);
		await nullEditPages(api, pageIds, {
			retry: 50,
			summary: withBotSummary(NULL_EDIT_SUMMARY),
		});
	});
}
