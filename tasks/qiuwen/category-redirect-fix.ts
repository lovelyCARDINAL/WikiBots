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
import { queueCategoryRedirectEdit, type CategoryRedirectEdit, type CategoryRedirectMember } from '#lib/wiki/categoryRedirectEdits.ts';
import type { CategoryToken } from '#lib/wiki/parserTypes.ts';
import { deniesBotEdit } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import {
	applyRedirectEdits,
	extractSoftCategoryRedirect,
	createQiuwenCategoryRedirectRewrite,
} from './lib/category-redirect-rules.ts';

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

function categoryTitle(value: string) {
	const title = Parser.normalizeTitle(value);
	return title.valid && title.ns === 14 && !title.interwiki && title.fragment === undefined ? title : undefined;
}

/** Resolve only edges already present in this batch; never query a downstream target. */
export function resolveBatchCategoryTargets(
	pages: ReadonlyArray<Pick<RedirectCategoryPage, 'pageid' | 'title'>>,
	redirects: readonly MwRedirectItem[],
	contentByPageId: ReadonlyMap<number, string>,
): ReadonlyMap<string, string> {
	const edges = new Map<string, string | undefined>();
	for (const { from, to, tofragment } of redirects) {
		const source = categoryTitle(from)?.title;
		if (source) {
			edges.set(source, !tofragment ? categoryTitle(to)?.title : undefined);
		}
	}
	for (const { pageid, title } of pages) {
		const source = categoryTitle(title)?.title;
		if (source && !edges.has(source)) {
			const target = extractSoftCategoryRedirect(contentByPageId.get(pageid) ?? '');
			edges.set(source, target ? categoryTitle(`Category:${target}`)?.title : undefined);
		}
	}

	const resolved = new Map<string, string>();
	for (const { title } of pages) {
		const visited = new Set<string>();
		let target = categoryTitle(title)?.title;
		while (target && edges.has(target) && !visited.has(target)) {
			visited.add(target);
			target = edges.get(target);
		}
		if (target && !visited.has(target)) {
			resolved.set(title, Parser.normalizeTitle(target).main);
		}
	}
	return resolved;
}

/**
 * Confirm spellings with the site's title converter, not a local text conversion.
 * Never follow redirects here: the returned page must be the old category itself.
 */
export async function findDirectCategoryAliases(
	api: MediaWikiApi,
	members: readonly CategoryRedirectMember[],
	page: Pick<RedirectCategoryPage, 'pageid'>,
	target: string,
	variants: ReadonlySet<string>,
	resolved: Map<string, number | undefined>,
): Promise<Set<string>> {
	const known = new Set([...variants, target].map((name) => categoryTitle(`Category:${name}`)?.title));
	const candidates = new Set<string>();
	for (const { revisions } of members) {
		const { content } = revisions?.[0] ?? {};
		if (!content) {
			continue;
		}
		const root = Parser.parse(content);
		if (deniesBotEdit(root)) {
			continue;
		}
		for (const link of root.querySelectorAll<CategoryToken>('category')) {
			const key = categoryTitle(link.name)?.title;
			if (key && !known.has(key)) {
				candidates.add(key);
			}
		}
	}
	const unknown = [...candidates].filter((key) => !resolved.has(key));
	for (let i = 0; i < unknown.length; i += 50) {
		const titles = unknown.slice(i, i + 50);
		const { data } = await api.post<{
			query?: {
				normalized?: MwRedirectItem[];
				converted?: MwRedirectItem[];
				pages?: Array<{ pageid?: number; ns: number; title: string }>;
			};
		}>({ action: 'query', titles, converttitles: true, formatversion: 2 }, { retry: 50 });
		const query = data?.query;
		if (data?.warnings || !Array.isArray(query?.pages)) {
			throw new Error('求闻未完整返回分类标题转换结果');
		}
		const keyOf = (title: string) => categoryTitle(title)?.title;
		const titleMap = (items: readonly MwRedirectItem[] = []) => new Map(
			items.map(({ from, to }) => [keyOf(from), keyOf(to)]),
		);
		const normalized = titleMap(query.normalized);
		const converted = titleMap(query.converted);
		const pageIds = new Map(query.pages.filter(({ ns }) => ns === 14).map(({ title, pageid }) => [keyOf(title), pageid]));
		for (const title of titles) {
			const key = normalized.get(title) ?? title;
			resolved.set(title, pageIds.get(converted.get(key) ?? key));
		}
	}
	return new Set([...candidates].flatMap((key) => {
		const main = categoryTitle(key)?.main;
		return main && resolved.get(key) === page.pageid ? [main] : [];
	}));
}

async function processCategoryRedirect(
	api: MediaWikiApi,
	page: RedirectCategoryPage,
	target: string | undefined,
	contentData: Record<number, CategoryRedirectEdit>,
	resolved: Map<string, number | undefined>,
): Promise<void> {
	const { title, varianttitles } = page;
	try {
		if (!target) {
			console.warn(`qiuwen ${title}：批次内无法确认重定向目标，或存在循环`);
			return;
		}

		const variant = new Set<string>(
			Object.values(varianttitles ?? { zh: title }).map((item) => item.replace(/^(?:Category|分类|分類):/i, '')),
		);

		const members = await fetchPaginatedPages<CategoryRedirectMember>(api, {
			prop: 'revisions',
			generator: 'categorymembers',
			rvprop: 'ids|content',
			gcmtitle: title,
			gcmlimit: '500',
		}, { retry: 50 });

		let aliases: Set<string> | undefined;
		try {
			aliases = await findDirectCategoryAliases(api, members, page, target, variant, resolved);
		} catch (error) {
			console.error(`qiuwen ${title} 查询混写分类失败:`, error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
		const rewrite = createQiuwenCategoryRedirectRewrite(title, target, variant, aliases);
		for (const member of members) {
			if (queueCategoryRedirectEdit(contentData, member, rewrite, deniesBotEdit)) {
				console.log(`qiuwen ${member.pageid}: ${title} → ${target}`);
			}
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

			const targets = resolveBatchCategoryTargets(batchPages, redirects, contentByPageId);
			const contentData: Record<number, CategoryRedirectEdit> = {};
			const resolved = new Map<string, number | undefined>();
			await mapLimit(batchPages, 1, (page) => processCategoryRedirect(api, page, targets.get(page.title), contentData, resolved));
			const editCount = Object.keys(contentData).length;
			if (editCount > 0) {
				console.info(`qiuwen: 提交第 ${batchIndex}/${totalBatches} 批（${editCount}个页面）`);
				await applyRedirectEdits(api, contentData);
			}
		}
	});
}
