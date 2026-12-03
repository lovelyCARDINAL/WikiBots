import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchPaginatedPages } from '#lib/api/paginate.ts';
import moegirlParserConfig from '#lib/config/parser/moegirl.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwAllUser, MwQueryResponse, MwRedirectItem } from '#lib/types/mediawiki.d.ts';
import { updatePageCategories } from '#lib/wiki/categories.ts';
import { categoryName } from '#lib/wiki/categoryParameters.ts';
import {
	applyRedirectEdits,
	updateCmTemplates,
	updateZhTemplates,
} from './redirectFix.ts';

Parser.config = 'moegirl';
Parser.conversionTable = new Map(moegirlParserConfig.conversionTable);

const SITE_LIST = ['zh', 'cm'] as const;

interface RedirectCategoryPage {
	pageid: number;
	title: string;
	categoryinfo: { size: number };
	revisions: Array<{ user: string; timestamp: string }>;
	varianttitles?: Record<string, string>;
}

interface MemberPage {
	pageid: number;
	revisions: Array<{ content: string }>;
}

async function processCategoryRedirect(
	api: MediaWikiApi,
	site: typeof SITE_LIST[number],
	{ title, varianttitles }: RedirectCategoryPage,
	redirects: MwRedirectItem[] | undefined,
	contentData: Record<number, { content?: string; summary?: string }>,
): Promise<void> {
	try {
		const redirect = redirects?.find(({ from }) => from === title);
		const normalized = redirect && Parser.normalizeTitle(redirect.to);
		if (!normalized?.valid || normalized.ns !== 14 || normalized.interwiki || redirect?.tofragment
			|| normalized.fragment !== undefined || !normalized.main || normalized.title === Parser.normalizeTitle(title).title) {
			console.warn(`${site} ${title}：找不到重定向目标`);
			return;
		}
		const target = normalized.main;

		const variant = new Set<string>(
			[title, ...Object.values(varianttitles ?? {})].map((item) => Parser.normalizeTitle(item).main),
		);
		const variantNames = new Set(Array.from(variant, categoryName).filter((name) => name !== undefined));

		const members = await fetchPaginatedPages<MemberPage>(api, {
			prop: 'revisions',
			generator: 'categorymembers',
			rvprop: 'content',
			gcmtitle: title,
			gcmlimit: '500',
		}, { retry: 50 });

		for (const { pageid, revisions } of members) {
			const pending = contentData[pageid];
			const content = pending?.content ?? revisions?.[0]?.content;
			if (content === undefined) {
				continue;
			}
			const wikitext = Parser.parse(content);
			updatePageCategories(wikitext, target, variant);
			if (site === 'zh') {
				updateZhTemplates(wikitext, target, variantNames);
			} else {
				updateCmTemplates(wikitext, target, variantNames);
			}

			const updated = wikitext.toString();
			if (updated === content) {
				continue;
			}
			contentData[pageid] ||= {};
			contentData[pageid].content = updated;
			const linkDiff = `[[${title.replace('Category:', 'Cat:')}]] → [[Cat:${target}]]`;
			contentData[pageid].summary = contentData[pageid].summary
				? `${contentData[pageid].summary}，${linkDiff}`
				: `修复分类重定向：${linkDiff}`;
			console.log(`${site} ${pageid}: ${title} → ${target}`);
		}
	} catch (error) {
		console.error(`${site} ${title} 处理失败:`, error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

async function processSite(
	site: typeof SITE_LIST[number],
	zhapi: MediaWikiApi,
	userlist: string[],
): Promise<void> {
	const api: MediaWikiApi = site === 'zh' ? zhapi : await createAndLogin(site, 'bot', 75);

	let pages = await fetchPaginatedPages<RedirectCategoryPage>(api, {
		prop: 'categoryinfo|info|revisions',
		generator: 'categorymembers',
		cllimit: 'max',
		inprop: 'varianttitles',
		rvprop: 'timestamp|user',
		gcmtitle: 'Category:已重定向的分类',
		gcmprop: 'ids|title',
		gcmtype: 'subcat',
		gcmlimit: 'max',
	}, { retry: 50 });

	pages = pages.filter(({ categoryinfo }) => (categoryinfo?.size ?? 0) > 0);
	console.info(`${site}: ${pages.length}个已重定向分类尚未清空`);
	if (!pages.length) {
		console.log(`${site}: 没有需要修复的已重定向分类`);
		return;
	}

	const cutoff = Date.now() - 3 * DAY_MS;
	pages = pages.filter(({ revisions }) => {
		const rev = revisions?.[0];
		return rev ? userlist.includes(rev.user) || Date.parse(rev.timestamp) < cutoff : false;
	});
	console.info(`${site}: ${pages.length}个已重定向分类符合自动修复条件`);
	if (!pages.length) {
		return;
	}

	const { data: redirectRes } = await api.post<MwQueryResponse<{ redirects?: MwRedirectItem[] }>>({
		redirects: true,
		pageids: pages.map(({ pageid }) => String(pageid)),
	}, { retry: 50 });
	const redirects = redirectRes?.query?.redirects;

	const contentData: Record<number, { content?: string; summary?: string }> = {};
	await mapLimit(pages, 5, (page) => processCategoryRedirect(api, site, page, redirects, contentData));
	await applyRedirectEdits(api, site, contentData);
}

await runTask('Category/fixRedirect', async () => {
	const zhapi = await createAndLogin('zh', 'bot', 75);

	const { data } = await zhapi.post<MwQueryResponse<{ allusers?: MwAllUser[] }>>({
		list: 'allusers',
		augroup: ['sysop', 'bot', 'patroller', 'honoredmaintainer', 'goodeditor', 'extendedconfirmed', 'staff'],
		aulimit: 'max',
	}, { retry: 50 });
	const userlist = (data?.query?.allusers ?? []).map(({ name }) => name);
	console.info(`共${userlist.length}个延确或优编及以上用户`);

	await Promise.all(SITE_LIST.map(async (site) => {
		try {
			await processSite(site, zhapi, userlist);
		} catch (error) {
			console.error(`${site} 执行失败:`, error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	}));

});
