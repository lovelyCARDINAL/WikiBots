import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchPaginatedPages } from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { MwAllUser, MwQueryResponse, MwRedirectItem } from '#lib/types/mediawiki.d.ts';
import { updatePageCategories } from '#lib/wiki/categories.ts';
import { deniesBotEdit } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import {
	applyRedirectEdits,
	extractSoftCategoryRedirect,
	updateQiuwenTemplates,
	type CategoryRedirectEdit,
} from './redirectFix.ts';

useQiuwenParser();

const TRUSTED_USER_GROUPS = [
	'sysop',
	'bot',
	'patroller',
	'autoreviewer',
	'templateeditor',
	'senioreditor',
	'interface-admin',
	'suppress',
	'steward',
	'qiuwen',
	'flood',
];

const SKIP_MAINTENANCE_CATEGORIES = new Set([
	'Category:尚未清空的已重定向分類',
	'Category:尚未清空的已重定向分类',
	'Category:错误的已重定向分类',
]);

const CATEGORY_BATCH_SIZE = 200;

interface RedirectCategoryPage {
	pageid: number;
	title: string;
	categoryinfo?: { size: number };
	revisions?: Array<{ user?: string; timestamp?: string }>;
	varianttitles?: Record<string, string>;
}

interface MemberPage {
	pageid: number;
	revisions?: Array<{ content?: string; revid?: number }>;
}

function resolveCategoryTarget(
	page: RedirectCategoryPage,
	redirects: MwRedirectItem[],
	contentByPageId: Map<number, string>,
): string | undefined {
	const redirect = redirects.find(({ from }) => from === page.title);
	if (redirect) {
		const target = Parser.normalizeTitle(redirect.to);
		if (target.valid && target.ns === 14 && !target.interwiki && !redirect.tofragment && target.fragment === undefined) {
			return target.main;
		}
		return undefined;
	}
	const content = contentByPageId.get(page.pageid);
	return content ? extractSoftCategoryRedirect(content) : undefined;
}

async function processCategoryRedirect(
	api: MediaWikiApi,
	page: RedirectCategoryPage,
	redirects: MwRedirectItem[],
	contentByPageId: Map<number, string>,
	contentData: Record<number, CategoryRedirectEdit>,
): Promise<void> {
	const { title, varianttitles } = page;
	try {
		const target = resolveCategoryTarget(page, redirects, contentByPageId);
		if (!target) {
			console.warn(`qiuwen ${title}：找不到重定向目标`);
			return;
		}
		if (Parser.normalizeTitle(`Category:${target}`).title === Parser.normalizeTitle(title).title) {
			console.warn(`qiuwen ${title}：重定向目标与自身相同`);
			return;
		}

		const variant = new Set<string>(
			Object.values(varianttitles ?? { zh: title }).map((item) => item.replace(/^(?:Category|分类|分類):/i, '')),
		);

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
			if (!pending && deniesBotEdit(wikitext)) {
				continue;
			}
			updatePageCategories(wikitext, target, variant);
			updateQiuwenTemplates(wikitext, target, variant);
			const after = wikitext.toString();
			if (after === content) {
				continue;
			}

			const linkDiff = `[[${title.replace(/^Category:/, 'Cat:')}]] → [[Cat:${target}]]`;
			contentData[pageid] = {
				content: after,
				revid,
				summary: pending ? `${pending.summary}，${linkDiff}` : `修复分类重定向：${linkDiff}`,
			};
			console.log(`qiuwen ${pageid}: ${title} → ${target}`);
		}
	} catch (error) {
		console.error(`qiuwen ${title} 处理失败:`, error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

if (import.meta.main) {
	await runTask('qiuwen/category/fixRedirect', async () => {
		const api = await createAndLogin('qiuwen', 'bot', 75);

		const { data } = await api.post<MwQueryResponse<{ allusers?: MwAllUser[] }>>({
			list: 'allusers',
			augroup: TRUSTED_USER_GROUPS,
			aulimit: 'max',
		}, { retry: 50 });
		const userlist = (data?.query?.allusers ?? []).map(({ name }) => name);
		console.info(`共${userlist.length}个巡查豁免及以上用户`);

		let pages = await fetchPaginatedPages<RedirectCategoryPage>(api, {
			prop: 'categoryinfo|info|revisions',
			generator: 'categorymembers',
			inprop: 'varianttitles',
			rvprop: 'timestamp|user',
			gcmtitle: 'Category:已重定向的分类',
			gcmprop: 'ids|title',
			gcmtype: 'subcat',
			gcmlimit: 'max',
		}, { retry: 50 });

		pages = pages.filter(({ title, categoryinfo }) => !SKIP_MAINTENANCE_CATEGORIES.has(title) && (categoryinfo?.size ?? 0) > 0);
		console.info(`qiuwen: ${pages.length}个已重定向分类尚未清空`);
		if (!pages.length) {
			console.log('qiuwen: 没有需要修复的已重定向分类');
			return;
		}

		const cutoff = Date.now() - 3 * DAY_MS;
		pages = pages.filter(({ revisions }) => {
			const rev = revisions?.[0];
			if (!rev) {
				return false;
			}
			return Boolean(rev.user && userlist.includes(rev.user))
				|| Boolean(rev.timestamp && Date.parse(rev.timestamp) < cutoff);
		});
		console.info(`qiuwen: ${pages.length}个已重定向分类符合自动修复条件`);
		if (!pages.length) {
			return;
		}

		const totalBatches = Math.ceil(pages.length / CATEGORY_BATCH_SIZE);
		for (let i = 0; i < pages.length; i += CATEGORY_BATCH_SIZE) {
			const batchIndex = i / CATEGORY_BATCH_SIZE + 1;
			const batchPages = pages.slice(i, i + CATEGORY_BATCH_SIZE);
			console.info(`qiuwen: 开始处理第 ${batchIndex}/${totalBatches} 批（${batchPages.length}个分类）`);

			const redirects: MwRedirectItem[] = [];
			const contentByPageId = new Map<number, string>();
			for (const batch of splitAndJoin(batchPages.map(({ pageid }) => pageid), 50)) {
				const { data: targetRes } = await api.post<MwQueryResponse<{
					redirects?: MwRedirectItem[];
					pages?: Record<string, { pageid?: number; revisions?: Array<{ content?: string }> }>
						| Array<{ pageid?: number; revisions?: Array<{ content?: string }> }>;
				}>>({
					prop: 'revisions',
					rvprop: 'content',
					redirects: true,
					pageids: batch,
				}, { retry: 50 });
				if (targetRes?.query?.redirects) {
					redirects.push(...targetRes.query.redirects);
				}
				const rawPages = targetRes?.query?.pages;
				for (const p of Array.isArray(rawPages) ? rawPages : Object.values(rawPages ?? {})) {
					const content = p.revisions?.[0]?.content;
					if (typeof p.pageid === 'number' && typeof content === 'string') {
						contentByPageId.set(p.pageid, content);
					}
				}
			}

			const contentData: Record<number, CategoryRedirectEdit> = {};
			await mapLimit(batchPages, 1, (page) => processCategoryRedirect(api, page, redirects, contentByPageId, contentData));
			const editCount = Object.keys(contentData).length;
			if (editCount > 0) {
				console.info(`qiuwen: 提交第 ${batchIndex}/${totalBatches} 批（${editCount}个页面）`);
				await applyRedirectEdits(api, contentData);
			}
		}
	});
}
