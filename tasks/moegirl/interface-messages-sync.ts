import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';

const SITE_LIST = ['zh', 'cm'] as const;
type Site = (typeof SITE_LIST)[number];
const api = {} as Record<Site, MediaWikiApi>;

const SUMMARY: Record<string, string> = {
	Abusefilter: '同步滥用过滤器消息',
	Titleblacklist: '同步标题黑名单警告消息',
	Gadget: '同步小工具界面消息',
	Widget: '同步微件页面',
};

interface RevisionPage {
	title: string;
	missing?: boolean;
	revisions?: Array<{ timestamp?: string; content: string }>;
}

/**
 * 从指定站点的 MediaWiki:Gadgets-definition 解析所有 gadget 名称。
 */
async function parseGadgetNames(siteApi: MediaWikiApi): Promise<string[]> {
	try {
		const { data } = await siteApi.post<{
			query?: { pages?: Array<{ revisions?: Array<{ content?: string }> }> };
		}>({
			prop: 'revisions',
			titles: 'MediaWiki:Gadgets-definition',
			rvprop: 'content',
		}, {
			retry: 15,
		});
		const content = data?.query?.pages?.[0]?.revisions?.[0]?.content;
		if (!content) {
			console.warn('MediaWiki:Gadgets-definition 未找到有效内容，跳过 Gadget 同步');
			process.exitCode = 1;
			return [];
		}
		return content
			.split('\n')
			.filter((line) => line.startsWith('*'))
			.map((line) => line.replace(/^\*\s*/, '').split(/[|[]/)[0].trim())
			.filter(Boolean);
	} catch (error) {
		if (warnRestrictedPageRead(error, 'MediaWiki:Gadgets-definition')) {
			markTaskIncomplete('同步 Gadget 界面消息', '共享站的 Gadgets-definition 无法读取。');
			return [];
		}
		console.error('读取 MediaWiki:Gadgets-definition 失败，跳过 Gadget 同步:', error);
		process.exitCode = 1;
		return [];
	}
}

/**
 * 将 MediaWiki query.pages 转换为按标题索引的 Map（兼容 normalized 标题）。
 */
function buildPageMap(data: { query?: { normalized?: Array<{ from: string; to: string }>; pages?: RevisionPage[] } }): Map<string, RevisionPage> {
	const pageMap = new Map<string, RevisionPage>();
	const normalizedMap = new Map<string, string>(
		(data?.query?.normalized ?? []).map(({ from, to }) => [to, from]),
	);
	for (const page of data?.query?.pages ?? []) {
		pageMap.set(page.title, page);
		const originalTitle = normalizedMap.get(page.title);
		if (originalTitle) {
			pageMap.set(originalTitle, page);
		}
	}
	return pageMap;
}

await runTask('Interface/messages', async () => {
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
		const setData = JSON.parse(content) as Record<string, { title?: string[]; exclude?: string[]; site?: Site[] }>;
		const suffixes = ['', '/zh-hans', '/zh-cn', '/zh-hant', '/zh-tw', '/zh-hk'];

		// 从 cm 站 Gadgets-definition 解析 gadget 列表，排除 JSON 配置中的黑名单
		const gadgetExclude = new Set<string>(setData.Gadget?.exclude ?? []);
		const gadgetSite: Site[] = setData.Gadget?.site ?? ['cm'];
		const gadgetNames = await parseGadgetNames(api.cm);
		const gadgetPages: Array<[string, string, Site[]]> = gadgetNames
			.filter((name) => !gadgetExclude.has(name))
			.flatMap((name) => suffixes
				.map((suffix): [string, string, Site[]] => [`MediaWiki:Gadget-${name}${suffix}`, 'Gadget', gadgetSite]),
			);

		// 从 JSON 配置读取其余分组（Abusefilter、Titleblacklist、Widget）
		const configPages: Array<[string, string, Site[]]> = Object.entries(setData)
			.filter(([key]) => key !== 'Gadget')
			.flatMap(([key, value]) => {
				const titles = value.title ?? [];
				const sites = value.site ?? [];
				// Widget 命名空间不需要拼接 /zh-hans 等语言后缀，且 title 应包含或自动补全 Widget: 前缀
				if (key === 'Widget') {
					return titles.map((title): [string, string, Site[]] => [
						title.startsWith('Widget:') ? title : `Widget:${title}`,
						key,
						sites,
					]);
				}
				return titles.flatMap((title) => suffixes
					.map((suffix): [string, string, Site[]] => [`MediaWiki:${title}${suffix}`, key, sites]),
				);
			});

		return [...gadgetPages, ...configPages];
	})();

	const cutoff = Date.now() - 16 * DAY_MS;

	const pagelist: Array<[string, string, Site[], string]> = await (async () => {
		const { data: zhData } = await api.zh.post<{
			query?: { normalized?: Array<{ from: string; to: string }>; pages?: RevisionPage[] };
		}>({
			prop: 'revisions',
			titles: pageGroup.map(([title]) => title),
			rvprop: 'timestamp|content',
		}, {
			retry: 15,
		});
		const zhPages = buildPageMap(zhData);

		// 对于 16 天内未编辑的 Gadget 页面，检查目标站点是否缺失或内容过期，避免新启用小工具的消息被跳过
		const staleGadgetCandidates = pageGroup.filter(([title, key]) => {
			if (key !== 'Gadget') {
				return false;
			}
			const page = zhPages.get(title);
			const rev = page?.revisions?.[0];
			return Boolean(page && !page.missing && rev?.timestamp && Date.parse(rev.timestamp) <= cutoff);
		});

		const targetPageMaps = new Map<Site, Map<string, RevisionPage>>();
		if (staleGadgetCandidates.length > 0) {
			const targetSites = [...new Set(staleGadgetCandidates.flatMap(([, , sites]) => sites))]
				.filter((site) => api[site]);
			await Promise.all(targetSites.map(async (site) => {
				const siteTitles = staleGadgetCandidates
					.filter(([, , sites]) => sites.includes(site))
					.map(([title]) => title);
				const { data: targetData } = await api[site].post<{
					query?: { normalized?: Array<{ from: string; to: string }>; pages?: RevisionPage[] };
				}>({
					prop: 'revisions',
					titles: siteTitles,
					rvprop: 'content',
				}, {
					retry: 15,
				});
				targetPageMaps.set(site, buildPageMap(targetData));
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
