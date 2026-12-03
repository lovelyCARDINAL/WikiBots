import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchPaginatedPages } from '#lib/api/paginate.ts';
import moegirlParserConfig from '#lib/config/parser/moegirl.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { MwAllUser, MwQueryResponse, MwRedirectItem } from '#lib/types/mediawiki.d.ts';
import { updatePageCategories } from '#lib/wiki/categories.ts';
import { categoryName } from '#lib/wiki/categoryParameters.ts';
import {
	applyRedirectEdits,
	updateCmTemplates,
	updateZhTemplates,
	type CategoryRedirectEdit,
} from './redirectFix.ts';

Parser.config = 'moegirl';
Parser.conversionTable = new Map(moegirlParserConfig.conversionTable);

const SITE_LIST = ['zh', 'cm'] as const;
const CATEGORY_BATCH_SIZE = 500;

interface RedirectCategoryPage {
	pageid: number;
	title: string;
	categoryinfo: { size: number };
	revisions: Array<{ user: string; timestamp: string }>;
	varianttitles?: Record<string, string>;
}

interface MemberPage {
	pageid: number;
	revisions?: Array<{ content?: string; revid?: number }>;
}

async function processCategoryRedirect(
	api: MediaWikiApi,
	site: typeof SITE_LIST[number],
	{ title, varianttitles }: RedirectCategoryPage,
	redirects: MwRedirectItem[],
	contentData: Record<number, CategoryRedirectEdit>,
): Promise<void> {
	try {
		const redirect = redirects.find(({ from }) => from === title);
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
			rvprop: 'ids|content',
			gcmtitle: title,
			gcmlimit: '500',
		}, { retry: 50 });

		for (const { pageid, revisions } of members) {
			const revision = revisions?.[0];
			const pending = contentData[pageid];
			const content = pending?.content ?? revision?.content;
			const revid = pending?.revid ?? revision?.revid;
			if (typeof content !== 'string' || !revid) {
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
			const linkDiff = `[[${title.replace('Category:', 'Cat:')}]] → [[Cat:${target}]]`;
			contentData[pageid] = {
				content: updated,
				revid,
				summary: pending ? `${pending.summary}，${linkDiff}` : `修复分类重定向：${linkDiff}`,
			};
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

	const totalBatches = Math.ceil(pages.length / CATEGORY_BATCH_SIZE);
	for (let i = 0; i < pages.length; i += CATEGORY_BATCH_SIZE) {
		const batchIndex = i / CATEGORY_BATCH_SIZE + 1;
		const batchPages = pages.slice(i, i + CATEGORY_BATCH_SIZE);
		console.info(`${site}: 开始处理第 ${batchIndex}/${totalBatches} 批（${batchPages.length}个分类）`);

		const redirects: MwRedirectItem[] = [];
		for (const batch of splitAndJoin(batchPages.map(({ pageid }) => pageid), 50)) {
			const { data: redirectRes } = await api.post<MwQueryResponse<{ redirects?: MwRedirectItem[] }>>({
				redirects: true,
				pageids: batch,
			}, { retry: 50 });
			if (redirectRes?.query?.redirects) {
				redirects.push(...redirectRes.query.redirects);
			}
		}

		const contentData: Record<number, CategoryRedirectEdit> = {};
		await mapLimit(batchPages, 5, (page) => processCategoryRedirect(api, site, page, redirects, contentData));
		const editCount = Object.keys(contentData).length;
		if (editCount > 0) {
			console.info(`${site}: 提交第 ${batchIndex}/${totalBatches} 批（${editCount}个页面）`);
			await applyRedirectEdits(api, contentData);
		}
	}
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
