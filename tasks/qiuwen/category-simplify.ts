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

async function readSource(api: MediaWikiApi, title: string, checkMembers = false) {
	const { data } = await queryWithRetry<CategoryQuery>(api, {
		action: 'query',
		titles: title,
		prop: 'info|revisions',
		inprop: 'varianttitles',
		rvprop: 'ids|content',
		rvslots: 'main',
		rvlimit: 2,
		...checkMembers && { list: 'categorymembers', cmtitle: title, cmlimit: 1 },
	}, { label: `读取分类 ${title}` });
	return { data, page: exactCategory(data, title) };
}

async function readTarget(api: MediaWikiApi, title: string): Promise<CategoryPage> {
	const { data } = await queryWithRetry<CategoryQuery>(api, {
		action: 'query', titles: title, prop: 'info',
	}, { label: `核对分类目标 ${title}` });
	return exactCategory(data, title);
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

export async function simplifyQiuwenCategory(api: MediaWikiApi, input: string): Promise<void> {
	const old = categoryTitle(input);
	const initial = await readSource(api, old.title);
	const { page } = initial;
	if (!page.pageid || page.missing) {
		console.warn(`${old.title} 不存在；未移动或删除页面。`);
		return;
	}
	const cn = page.varianttitles?.['zh-cn'];
	if (!cn) {
		console.warn(`${old.title} 未返回 zh-cn 分类标题，跳过。`);
		return;
	}
	const target = categoryTitle(cn);
	if (old.title === target.title) {
		console.info(`${old.title} 已是 zh-cn 标题，无需移动。`);
		return;
	}
	const targetBefore = await readTarget(api, target.title);
	let targetId = targetBefore.pageid;
	if (page.redirect) {
		if (!singleRedirectTo(initial, target.title) || !targetId || targetBefore.redirect) {
			console.warn(`${old.title} 不是指向现存目标的单版本重定向，跳过。`);
			return;
		}
	} else {
		if (!targetBefore.missing || targetId) {
			console.warn(`${target.title} 已存在，不覆盖、不合并。`);
			return;
		}
		try {
			const { data } = await api.postWithToken<{ move?: { from?: string; to?: string } }>('csrf', {
				action: 'move',
				fromid: page.pageid,
				to: target.title,
				reason: withBotSummary(`分类标题改用 zh-cn：[[${old.title}]] → [[${target.title}]]`),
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
		targetId = page.pageid;
	}

	const redirect = page.redirect ? initial : await readSource(api, old.title);
	const redirectRevision = singleRedirectTo(redirect, target.title);
	const liveTarget = await readTarget(api, target.title);
	if (!redirectRevision || liveTarget.pageid !== targetId || liveTarget.redirect) {
		console.warn(`无法核实 ${old.title} 的重定向或目标页，停止迁移。`);
		return;
	}

	const members = await fetchPaginatedPages<CategoryRedirectMember>(api, {
		generator: 'categorymembers',
		gcmtitle: old.title,
		gcmtype: 'page|subcat|file',
		gcmlimit: 'max',
		prop: 'revisions',
		rvprop: 'ids|content',
		rvslots: 'main',
	}, { retry: 15 });
	const edits: Record<number, CategoryRedirectEdit> = {};
	const rewrite = createQiuwenCategoryRedirectRewrite(old.title, target.main, new Set([old.main]));
	for (const member of members) {
		if (!queueCategoryRedirectEdit(edits, member, rewrite, deniesBotEdit)) {
			console.warn(`未改写 ${member.title ?? member.pageid}：无可安全替换的分类来源、读取不到正文或页面拒绝机器人。`);
		}
	}
	console.info(`${old.title}：读到 ${members.length} 个成员，${Object.keys(edits).length} 页进入迁移。`);
	await applyRedirectEdits(api, edits);

	const targetAfter = await readTarget(api, target.title);
	// Read membership and the exact old revision together, immediately before any deletion.
	const final = await readSource(api, old.title, true);
	const remaining = final.data.query?.categorymembers;
	if (process.exitCode || targetAfter.pageid !== targetId || targetAfter.redirect
		|| final.page.pageid !== redirect.page.pageid || singleRedirectTo(final, target.title) !== redirectRevision
		|| !Array.isArray(remaining) || remaining.length || final.data.continue?.cmcontinue) {
		console.warn(remaining?.[0]?.title
			? `${old.title} 保留旧重定向：仍有成员，例如 ${remaining[0].title}。`
			: `${old.title} 保留旧重定向：编辑失败或无法核实分类状态。`);
		return;
	}
	try {
		const { data } = await api.postWithToken<{ delete?: { title?: string } }>('csrf', {
			action: 'delete',
			pageid: final.page.pageid,
			reason: withBotSummary(`分类已迁移至[[${target.title}]]，旧分类已清空`),
			watchlist: 'nochange',
		});
		throwWriteApiErrors(data);
		if (!data?.delete?.title || categoryTitle(data.delete.title).title !== old.title) {
			throw new Error(`未能确认已删除 ${old.title}`);
		}
		console.info(`已删除清空的旧分类重定向 ${old.title}。`);
	} catch (error) {
		if (!warnPageProtection(error, old.title)) {
			throw error;
		}
	}
}

if (import.meta.main) {
	await runTask('qiuwen/category/simplify', async () => {
		const input = process.argv[2]?.trim();
		if (!input || process.argv.length !== 3) {
			throw new Error('请只指定一个分类标题。');
		}
		categoryTitle(input);
		const api = await createAndLogin('qiuwen', 'bot');
		await simplifyQiuwenCategory(api, input);
	});
}
