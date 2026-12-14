import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { type Protection, protectionUpdate } from './lib/protection-update.ts';

const SITE_LIST = ['zh', 'cm'] as const;
type Site = (typeof SITE_LIST)[number];
const api = {} as Record<Site, MediaWikiApi>;

export async function ensureInterfaceProtection(
	api: MediaWikiApi,
	title: string,
	missing: boolean,
	current: Protection[],
): Promise<boolean> {
	const update = protectionUpdate(current, missing ? { create: 'sysop' } : { edit: 'sysop', move: 'sysop' });
	if (!update) {
		return false;
	}
	await safePostWithToken(api, 'csrf', {
		action: 'protect',
		title,
		...update,
		reason: '公告、原因表单和黑白名单等仅限管理员使用的页面',
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		retry: 50,
	});
	return true;
}

async function main(): Promise<void> {
	console.groupCollapsed('LOGIN');
	await Promise.all(SITE_LIST.map(async (site) => {
		api[site] = await createAndLogin(site, 'abot');
	}));
	console.groupEnd();

	const pageGroup = await (async () => {
		const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await api.zh.post<{
			query: { pages: Array<{ revisions: Array<{ content: string }> }> };
		}>({
			prop: 'revisions',
			titles: 'User:星海子/BotConfig/interfaceProtection.json',
			rvprop: 'content',
		}, {
			retry: 15,
		});
		const setData = JSON.parse(content) as Record<string, { site: Site[]; title: string[] }>;
		const results: Partial<Record<Site, string[]>> = {};
		Object.keys(setData).forEach((key) => {
			setData[key].site.forEach((site) => {
				results[site] = results[site]
					?.concat(setData[key].title.map((title) => `MediaWiki:${title}`))
					|| setData[key].title.map((title) => `MediaWiki:${title}`);
			});
		});
		return results;
	})();

	await Promise.all(SITE_LIST.map(async (site) => {
		await api[site].post<{ query: { pages: Array<{ title: string; missing?: boolean; protection: Protection[] }> } }>({
			prop: 'info',
			titles: pageGroup[site],
			inprop: 'protection',
		}, {
			retry: 15,
		}).then(async ({ data: { query: { pages } } }) => {
			console.groupCollapsed(site.toUpperCase());
			await mapLimit(pages, 5, async ({ title, missing, protection }) => {
				if (!await ensureInterfaceProtection(api[site], title, Boolean(missing), protection)) {
					console.log(`${title} is protected`);
				}
			});
			console.groupEnd();
		});
	}));
}

if (import.meta.main) {
	await runTask('Interface/protect', main);
}
