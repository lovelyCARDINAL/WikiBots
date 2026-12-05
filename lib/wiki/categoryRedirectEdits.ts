import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { assertEditSuccess, isEditConflict, queryWithRetry } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import type { WikiToken } from './parserTypes.ts';

export interface CategoryRedirectRewrite {
	linkDiff: string;
	apply: (wikitext: WikiToken, title?: string) => void;
}

export interface CategoryRedirectEdit {
	content: string;
	revid: number;
	rewrites: CategoryRedirectRewrite[];
}

interface CategoryRedirectEditOptions {
	site: string;
	concurrency: number;
	changeTag?: string;
	formatSummary?: (summary: string) => string;
	deniesBotEdit?: (wikitext: WikiToken) => boolean;
}

interface Revision {
	content?: string;
	revid?: number;
	slots?: { main?: { content?: string } };
}

export interface CategoryRedirectMember {
	pageid: number;
	title?: string;
	revisions?: Revision[];
}

function rewriteCategoryRedirect(
	content: string,
	rewrite: CategoryRedirectRewrite,
	title: string | undefined,
	deniesBotEdit?: CategoryRedirectEditOptions['deniesBotEdit'],
): string | undefined {
	const wikitext = Parser.parse(content);
	if (deniesBotEdit?.(wikitext)) {
		return undefined;
	}
	rewrite.apply(wikitext, title);
	const updated = wikitext.toString();
	return updated === content ? undefined : updated;
}

export function queueCategoryRedirectEdit(
	edits: Record<number, CategoryRedirectEdit>,
	{ pageid, title, revisions }: CategoryRedirectMember,
	rewrite: CategoryRedirectRewrite,
	deniesBotEdit?: CategoryRedirectEditOptions['deniesBotEdit'],
): boolean {
	const pending = edits[pageid];
	const revision = pending ?? revisions?.[0];
	if (typeof revision?.content !== 'string' || !revision.revid) {
		return false;
	}
	const content = rewriteCategoryRedirect(revision.content, rewrite, title, pending ? undefined : deniesBotEdit);
	if (content === undefined) {
		return false;
	}
	const rewrites = pending?.rewrites ?? [];
	rewrites.push(rewrite);
	edits[pageid] = { content, revid: revision.revid, rewrites };
	return true;
}

export async function applyCategoryRedirectEdits(
	api: MediaWikiApi,
	edits: Record<number, CategoryRedirectEdit>,
	options: CategoryRedirectEditOptions,
): Promise<void> {
	const { site, concurrency, changeTag, formatSummary, deniesBotEdit } = options;
	await mapLimit(Object.entries(edits), concurrency, async ([pageid, edit]) => {
		const label = `${site} ${pageid}`;
		const submit = async ({ content, revid, rewrites }: CategoryRedirectEdit) => {
			const summary = `修复分类重定向：${rewrites.map(({ linkDiff }) => linkDiff).join('，')}`;
			const { data } = await api.postWithToken('csrf', {
				action: 'edit',
				pageid,
				text: content,
				baserevid: revid,
				summary: formatSummary?.(summary) ?? summary,
				minor: true,
				bot: true,
				nocreate: true,
				...changeTag && { tags: changeTag },
				watchlist: 'nochange',
			}, { retry: 50 });
			assertEditSuccess(data);
			console.log(JSON.stringify(data));
		};

		try {
			try {
				await submit(edit);
				return;
			} catch (error) {
				if (!isEditConflict(error)) {
					throw error;
				}
			}

			const { data } = await queryWithRetry<{
				query?: { pages?: Record<string, CategoryRedirectMember> | CategoryRedirectMember[] };
			}>(api, {
				action: 'query',
				pageids: pageid,
				prop: 'revisions',
				rvprop: 'ids|content',
				rvslots: 'main',
			}, { label: `${label} 获取最新版本` });
			const latestPage = Object.values(data?.query?.pages ?? {})[0];
			const revision = latestPage?.revisions?.[0];
			const latestContent = revision?.slots?.main?.content ?? revision?.content;
			if (typeof latestContent !== 'string' || !revision?.revid || revision.revid === edit.revid) {
				console.warn(`${label} 跳过: 编辑冲突后未取得可用的新版本`);
				return;
			}

			const rewrites: CategoryRedirectRewrite[] = [];
			let content = latestContent;
			for (const rewrite of edit.rewrites) {
				const updated = rewriteCategoryRedirect(content, rewrite, latestPage?.title, deniesBotEdit);
				if (updated !== undefined) {
					content = updated;
					rewrites.push(rewrite);
				}
			}
			if (content !== latestContent) {
				await submit({ content, revid: revision.revid, rewrites });
			}
		} catch (error) {
			if (isEditConflict(error)) {
				console.warn(`${label} 跳过: 重试时再次发生编辑冲突`);
				return;
			}
			console.error(`${label} 编辑失败:`, error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	});
}
