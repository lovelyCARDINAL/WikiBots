import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { buildInterfaceMessagePageGroup, fetchInterfaceMessagePages, readSharedGadgetNames } from './lib/interface-messages.ts';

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

	const pagelist: Array<[string, string, Site[], string]> = await (async () => {
		const zhPages = await fetchInterfaceMessagePages(api.zh, pageGroup.map(([title]) => title), 'timestamp|content');

		// 对于 16 天内未编辑的 Gadget 页面，检查目标站点是否缺失或内容过期，避免新启用小工具的消息被跳过
		const staleGadgetCandidates = pageGroup.filter(([title, key]) => {
			if (key !== 'Gadget') {
				return false;
			}
			const page = zhPages.get(title);
			const rev = page?.revisions?.[0];
			return Boolean(page && !page.missing && rev?.timestamp && Date.parse(rev.timestamp) <= cutoff);
		});

		const targetPageMaps = new Map<Site, Awaited<ReturnType<typeof fetchInterfaceMessagePages>>>();
		if (staleGadgetCandidates.length > 0) {
			const targetSites = [...new Set(staleGadgetCandidates.flatMap(([, , sites]) => sites))]
				.filter((site) => api[site]);
			await Promise.all(targetSites.map(async (site) => {
				const siteTitles = staleGadgetCandidates
					.filter(([, , sites]) => sites.includes(site))
					.map(([title]) => title);
				targetPageMaps.set(site, await fetchInterfaceMessagePages(api[site], siteTitles, 'content'));
			}));
		}

		return pageGroup.flatMap((item) => {
			const [title, key, sites] = item;
			const zhPage = zhPages.get(title);
			const zhRev = zhPage?.revisions?.[0];
			const timestamp = Date.parse(zhRev?.timestamp ?? '');
			if (!zhPage || zhPage.missing || !zhRev || !Number.isFinite(timestamp)) {
				return [];
			}
			if (timestamp > cutoff) {
				return [ [...item, zhRev.content] ];
			}
			if (key !== 'Gadget') {
				return [];
			}
			const sitesToSync = sites.filter((site) => {
				const targetPage = targetPageMaps.get(site)?.get(title);
				const targetContent = targetPage?.revisions?.[0]?.content;
				return !targetPage || targetPage.missing || targetContent !== zhRev.content;
			});
			return sitesToSync.length > 0 ? [ [title, key, sitesToSync, zhRev.content] ] : [];
		});
	})();

	await Promise.all(SITE_LIST.slice(1).map(async (site) => {
		console.groupCollapsed(site.toUpperCase());
		const pages = pagelist.filter((item) => item[2].includes(site));
		await mapLimit(pages, 5, async ([title, key, , text]) => {
			await safePostWithToken(api[site], 'csrf', {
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
	}));

});
