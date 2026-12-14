import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { buildInterfaceMessagePageGroup, planInterfaceMessageSync, readSharedGadgetNames } from './lib/interface-messages.ts';

const SITE_LIST = ['zh', 'cm'] as const;
type Site = (typeof SITE_LIST)[number];
const api = {} as Record<Site, MediaWikiApi>;

const SUMMARY: Record<string, string> = {
	Abusefilter: '同步滥用过滤器消息',
	Titleblacklist: '同步标题黑名单警告消息',
	Gadget: '同步小工具界面消息',
};

await runTask('Interface/messages', async () => {
	const gadgetNames = await readSharedGadgetNames(process.argv[2] || 'interface-source', process.env.INTERFACE_GADGET_NAMES);
	console.groupCollapsed('LOGIN');
	await Promise.all(SITE_LIST.map(async (site) => {
		api[site] = await createAndLogin(site, 'ibot');
	}));
	console.groupEnd();

	const pageGroup = await (async () => {
		const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await api.zh.post<{
			query: { pages: Array<{ revisions: Array<{ content: string }> }> };
		}>({
			prop: 'revisions',
			titles: 'User:星海子/BotConfig/interfaceMessages.json',
			rvprop: 'content',
		}, {
			retry: 15,
		});
		return buildInterfaceMessagePageGroup(gadgetNames, JSON.parse(content));
	})();

	const cutoff = Date.now() - 16 * DAY_MS;

	const pages = await planInterfaceMessageSync(api.zh, api.cm, pageGroup, cutoff);
	console.groupCollapsed('CM');
	await mapLimit(pages, 5, async ({ title, key, text }) => {
		await safePostWithToken(api.cm, 'csrf', {
			action: 'edit',
			title,
			text,
			tags: 'Bot',
			bot: true,
			minor: true,
			summary: SUMMARY[key] || '同步界面消息',
			watchlist: 'nochange',
		}, {
			retry: 50,
		});
	});
	console.groupEnd();
});
