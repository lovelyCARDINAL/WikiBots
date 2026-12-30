import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate, { fetchPaginatedPages } from '#lib/api/paginate.ts';
import { REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { MwAllUser, MwQueryResponse, MwRedirectItem } from '#lib/types/mediawiki.d.ts';
import { addCategoryRedirectDocs } from '#lib/wiki/categoryRedirectDocs.ts';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit, type CategoryRedirectMember } from '#lib/wiki/categoryRedirectEdits.ts';
import { createDirectCategoryAliasFinder, queueCategoryRedirectWithAliasFallback } from '#lib/wiki/directCategoryAliases.ts';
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

function buildCategoryEdges(
	pages: ReadonlyArray<Pick<RedirectCategoryPage, 'pageid' | 'title'>>,
	redirects: readonly MwRedirectItem[],
	contentByPageId: ReadonlyMap<number, string>,
): Map<string, string | undefined> {
	const edges = new Map<string, string | undefined>();
	for (const { from, to, tofragment } of redirects) {
		const source = categoryTitle(from)?.getTitle();
		if (source) {
			edges.set(source, !tofragment ? categoryTitle(to)?.getTitle() : undefined);
		}
	}
	for (const { pageid, title } of pages) {
		const source = categoryTitle(title)?.getTitle();
		if (source && !edges.has(source)) {
			const target = extractSoftCategoryRedirect(contentByPageId.get(pageid) ?? '');
			edges.set(source, target ? categoryTitle(`Category:${target}`)?.getTitle() : undefined);
		}
	}

	return edges;
}

/** Resolve only edges already present in this batch; never query a downstream target. */
export function resolveBatchCategoryTargets(
	pages: ReadonlyArray<Pick<RedirectCategoryPage, 'pageid' | 'title'>>,
	redirects: readonly MwRedirectItem[],
	contentByPageId: ReadonlyMap<number, string>,
): ReadonlyMap<string, string> {
	const edges = buildCategoryEdges(pages, redirects, contentByPageId);

	const resolved = new Map<string, string>();
	for (const { title } of pages) {
		const visited = new Set<string>();
		let target = categoryTitle(title)?.getTitle();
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

async function processCategoryRedirect(
	api: MediaWikiApi,
	page: RedirectCategoryPage,
	target: string | undefined,
	contentData: Record<number, CategoryRedirectEdit>,
	findAliases: ReturnType<typeof createDirectCategoryAliasFinder>,
): Promise<void> {
	const { title, varianttitles } = page;
	try {
		if (!target) {
			console.warn(`qiuwen ${title}：批次内无法确认重定向目标，或存在循环`);
			return;
		}

		const variant = new Set<string>(
			[title, ...Object.values(varianttitles ?? {})].map((item) => Parser.normalizeTitle(item).main),
		);

		const members = await fetchPaginatedPages<CategoryRedirectMember>(api, {
			prop: 'revisions',
			generator: 'categorymembers',
			rvprop: 'ids|content|contentmodel',
			gcmtitle: title,
			gcmlimit: '500',
		}, { retry: 50 });

		await queueCategoryRedirectWithAliasFallback(
			await addCategoryRedirectDocs(api, members),
			(aliases) => createQiuwenCategoryRedirectRewrite(title, target, variant, aliases),
			(unmatched) => findAliases(unmatched, target, variant),
			(member, rewrite) => {
				const queued = queueCategoryRedirectEdit(contentData, member, rewrite, deniesBotEdit);
				if (queued) {
					console.log(`qiuwen ${member.pageid}: ${title} → ${target}`);
				}
				return queued;
			},
		);
	} catch (error) {
		console.error(`qiuwen ${title} 处理失败:`, error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

export async function readCategoryTargetEvidence(api: MediaWikiApi, batchPages: readonly RedirectCategoryPage[]) {
	const redirects: MwRedirectItem[] = [];
	const contentByPageId = new Map<number, string>();
	for (const batch of splitAndJoin(batchPages.map(({ pageid }) => pageid), REVISION_CONTENT_BATCH_SIZE)) {
		for await (const targetRes of paginate<MwQueryResponse<{
			redirects?: MwRedirectItem[];
			pages?: Record<string, { pageid?: number; revisions?: Array<{ content?: string }> }>
				| Array<{ pageid?: number; revisions?: Array<{ content?: string }> }>;
		}>>(api, {
			prop: 'revisions',
			rvprop: 'content',
			redirects: true,
			pageids: batch,
		}, { retry: 50 })) {
			if (targetRes.warnings) {
				throw new Error('求闻未返回完整的分类目标修订');
			}
			redirects.push(...targetRes.query?.redirects ?? []);
			const rawPages = targetRes.query?.pages;
			for (const p of Array.isArray(rawPages) ? rawPages : Object.values(rawPages ?? {})) {
				const content = p.revisions?.[0]?.content;
				if (typeof p.pageid === 'number' && typeof content === 'string') {
					contentByPageId.set(p.pageid, content);
				}
			}
		}
	}
	return { redirects, contentByPageId };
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

			const { redirects, contentByPageId } = await readCategoryTargetEvidence(api, batchPages);

			const targets = resolveBatchCategoryTargets(batchPages, redirects, contentByPageId);
			const contentData: Record<number, CategoryRedirectEdit> = {};
			const findAliases = createDirectCategoryAliasFinder(api, deniesBotEdit);
			await mapLimit(batchPages, 1, (page) => processCategoryRedirect(api, page, targets.get(page.title), contentData, findAliases));
			const editCount = Object.keys(contentData).length;
			if (editCount > 0) {
				console.info(`qiuwen: 提交第 ${batchIndex}/${totalBatches} 批（${editCount}个页面）`);
				await applyRedirectEdits(api, contentData);
			}
		}
	});
}
