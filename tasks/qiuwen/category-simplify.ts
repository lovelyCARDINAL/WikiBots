import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchPaginatedPages } from '#lib/api/paginate.ts';
import { queryWithRetry, throwWriteApiErrors, warnPageProtection } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit, type CategoryRedirectMember } from '#lib/wiki/categoryRedirectEdits.ts';
import type { RedirectTargetToken } from '#lib/wiki/parserTypes.ts';
import { deniesBotEdit, withBotSummary } from '#qiuwen/lib/bot.ts';
import { applyRedirectEdits, createQiuwenCategoryRedirectRewrite } from './lib/category-redirect-rules.ts';

interface CategoryPage {
	pageid?: number;
	title?: string;
	ns?: number;
	missing?: boolean;
	redirect?: boolean;
	varianttitles?: Record<string, string>;
	revisions?: Array<{ revid?: number; slots?: { main?: { content?: string } } }>;
}

interface CategoryQuery {
	query?: { pages?: Record<string, CategoryPage> | CategoryPage[]; categorymembers?: Array<{ title?: string }> };
	'continue'?: { rvcontinue?: unknown; cmcontinue?: unknown };
}

function categoryTitle(value: string) {
	const title = Parser.normalizeTitle(value.trim(), 14);
	if (!title.valid || title.ns !== 14 || !title.main || title.interwiki || title.fragment !== undefined) {
		throw new Error(`无效的分类标题：${value}`);
	}
	return title;
}

function exactCategory(data: CategoryQuery, title: string): CategoryPage {
	const page = Object.values(data.query?.pages ?? {}).find((item) => item.ns === 14 && item.title && categoryTitle(item.title).title === title);
	if (!page) {
		throw new Error(`API 未返回确切的分类页：${title}`);
	}
	return page;
}

async function readSource(api: MediaWikiApi, title: string) {
	const { data } = await queryWithRetry<CategoryQuery>(api, {
		action: 'query',
		titles: title,
		prop: 'info|revisions',
		inprop: 'varianttitles',
		rvprop: 'ids|content',
		rvslots: 'main',
		rvlimit: 2,
		formatversion: 2,
	}, { label: `读取分类 ${title}` });
	return { data, page: exactCategory(data, title) };
}

async function readCategoryInfo(api: MediaWikiApi, titles: string[]): Promise<CategoryQuery> {
	const { data } = await queryWithRetry<CategoryQuery>(api, {
		action: 'query', titles, prop: 'info', formatversion: 2,
	}, { label: `核对分类 ${titles.join('、')}` });
	return data;
}

function singleRedirectTo({ data, page }: Awaited<ReturnType<typeof readSource>>, target: string): number | undefined {
	const revision = page.revisions?.[0];
	const content = revision?.slots?.main?.content;
	if (!page.pageid || !page.redirect || page.revisions?.length !== 1 || data.continue?.rvcontinue
		|| !revision?.revid || typeof content !== 'string') {
		return;
	}
	const root = Parser.parse(content);
	const redirect = root.querySelector<RedirectTargetToken>('redirect-target')?.link;
	if (redirect?.valid && redirect.ns === 14 && !redirect.interwiki && redirect.fragment === undefined
		&& redirect.title === target
		&& root.childNodes.every((node) => node.type === 'redirect' || !node.toString().trim())) {
		return revision.revid;
	}
}

export async function simplifyQiuwenCategory(api: MediaWikiApi, sourceInput: string, targetInput: string): Promise<void> {
	const old = categoryTitle(sourceInput);
	const target = categoryTitle(targetInput);
	if (old.title === target.title) {
		console.info(`原分类和目标分类均为 ${old.title}，无需移动。`);
		return;
	}
	const initial = await readSource(api, old.title);
	const { page } = initial;
	if (!page.pageid || page.missing) {
		console.warn(`${old.title} 不存在；未移动页面。`);
		return;
	}
	const cn = page.varianttitles?.['zh-cn'];
	console.info(`${old.title}：zh-cn 建议 ${cn ?? '未返回'}；使用手动指定的目标 ${target.title}。`);
	if (!page.redirect) {
		const before = await readCategoryInfo(api, [old.title, target.title]);
		const targetBefore = exactCategory(before, target.title);
		if (!targetBefore.missing || targetBefore.pageid) {
			console.warn(`${target.title} 已存在，不覆盖、不合并。`);
			return;
		}
		const sourceBefore = exactCategory(before, old.title);
		if (sourceBefore.pageid !== page.pageid || sourceBefore.missing || sourceBefore.redirect) {
			console.warn(`${old.title} 的页面已变更，跳过移动。`);
			return;
		}
		try {
			const { data } = await api.postWithToken<{ move?: { from?: string; to?: string } }>('csrf', {
				action: 'move',
				from: old.title,
				to: target.title,
				reason: withBotSummary(`分类标题改用简体：[[${old.title}]] → [[${target.title}]]`),
				watchlist: 'nochange',
			});
			throwWriteApiErrors(data);
			if (!data?.move?.from || !data.move.to || categoryTitle(data.move.from).title !== old.title
				|| categoryTitle(data.move.to).title !== target.title) {
				throw new Error(`未能确认 ${old.title} 已移动到 ${target.title}`);
			}
		} catch (error) {
			if (warnPageProtection(error, old.title)) {
				return;
			}
			throw error;
		}
	}

	const redirect = page.redirect ? initial : await readSource(api, old.title);
	if (!singleRedirectTo(redirect, target.title)) {
		console.warn(`无法核实 ${old.title} 的重定向或目标页，停止迁移。`);
		return;
	}
	const aliases = new Set<string>();
	for (const value of Object.values(redirect.page.varianttitles ?? {})) {
		const variant = Parser.normalizeTitle(value);
		if (variant.valid && variant.ns === 14 && variant.main && !variant.interwiki && variant.fragment === undefined
			&& variant.title !== old.title && variant.title !== target.title) {
			aliases.add(variant.title);
		}
	}
	const live = await readCategoryInfo(api, [target.title, ...aliases]);
	const liveTarget = exactCategory(live, target.title);
	if (!liveTarget.pageid || liveTarget.missing || liveTarget.redirect || !page.redirect && liveTarget.pageid !== page.pageid) {
		console.warn(`无法核实 ${old.title} 的重定向或目标页，停止迁移。`);
		return;
	}
	const variants = new Set([old.main]);
	for (const alias of aliases) {
		// An existing category at the variant title can have its own members.
		if (exactCategory(live, alias).missing) {
			variants.add(categoryTitle(alias).main);
		}
	}

	const members = await fetchPaginatedPages<CategoryRedirectMember>(api, {
		generator: 'categorymembers',
		gcmtitle: old.title,
		gcmtype: 'page|subcat|file',
		gcmlimit: 'max',
		prop: 'revisions',
		rvprop: 'ids|content',
		rvslots: 'main',
		formatversion: 2,
	}, { retry: 15 });
	const edits: Record<number, CategoryRedirectEdit> = {};
	const rewrite = createQiuwenCategoryRedirectRewrite(old.title, target.main, variants);
	for (const member of members) {
		if (!queueCategoryRedirectEdit(edits, member, rewrite, deniesBotEdit)) {
			console.warn(`未改写 ${member.title ?? member.pageid}：无可安全替换的分类来源、读取不到正文或页面拒绝机器人。`);
		}
	}
	console.info(`${old.title}：读到 ${members.length} 个成员，${Object.keys(edits).length} 页进入迁移。`);
	await applyRedirectEdits(api, edits);

	// Wiki writes and category membership checks cannot be made atomic with deletion.
	// Always retain the redirect, even when the wiki reports no visible members.
	const { data } = await queryWithRetry<CategoryQuery>(api, {
		action: 'query', list: 'categorymembers', cmtitle: old.title, cmlimit: 1, formatversion: 2,
	}, { label: `查看 ${old.title} 的剩余成员` });
	const remaining = data.query?.categorymembers;
	if (remaining?.[0]?.title) {
		console.warn(`${old.title} 保留旧重定向：仍有成员，例如 ${remaining[0].title}。`);
	} else if (!process.exitCode && Array.isArray(remaining) && !remaining.length && !data.continue?.cmcontinue) {
		console.info(`${old.title} 暂未查到剩余成员；保留旧重定向，不自动删除。`);
	} else {
		console.warn(`${old.title} 保留旧重定向：编辑失败或无法核实剩余成员。`);
	}
}

if (import.meta.main) {
	await runTask('qiuwen/category/simplify', async () => {
		const source = process.argv[2]?.trim();
		const target = process.argv[3]?.trim();
		if (!source || !target || process.argv.length !== 4) {
			throw new Error('请分别指定原分类和目标分类的标题。');
		}
		categoryTitle(source);
		categoryTitle(target);
		const api = await createAndLogin('qiuwen', 'bot');
		await simplifyQiuwenCategory(api, source, target);
	});
}
