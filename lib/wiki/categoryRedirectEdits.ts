import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import { assertEditSuccess, isEditConflict, queryWithRetry, warnPageProtection } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import type { WikiToken } from './parserTypes.ts';

export interface CategoryRedirectRewrite {
	linkDiff: string;
	apply: (wikitext: WikiToken, title?: string) => boolean | void; // true if the edit depended on the page title
}

export interface CategoryRedirectEdit {
	content: string;
	revid: number;
	rewrites: CategoryRedirectRewrite[];
	expectedTitle?: string;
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
): { content: string; dependsOnTitle: boolean } | undefined {
	const wikitext = Parser.parse(content);
	if (deniesBotEdit?.(wikitext)) {
		return undefined;
	}
	const dependsOnTitle = rewrite.apply(wikitext, title) === true;
	const updated = wikitext.toString();
	return updated === content ? undefined : { content: updated, dependsOnTitle };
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
	// Keep all title-sensitive changes in a combined edit on the same title snapshot.
	const currentTitle = pending?.expectedTitle ?? title;
	const updated = rewriteCategoryRedirect(revision.content, rewrite, currentTitle, pending ? undefined : deniesBotEdit);
	if (!updated) {
		return false;
	}
	const rewrites = pending?.rewrites ?? [];
	rewrites.push(rewrite);
	const expectedTitle = pending?.expectedTitle ?? (updated.dependsOnTitle ? currentTitle : undefined);
	edits[pageid] = { content: updated.content, revid: revision.revid, rewrites, ...expectedTitle && { expectedTitle } };
	return true;
}

export async function applyCategoryRedirectEdits(
	api: MediaWikiApi,
	edits: Record<number, CategoryRedirectEdit>,
	options: CategoryRedirectEditOptions,
): Promise<void> {
	const { site, concurrency, changeTag, formatSummary, deniesBotEdit } = options;
	const applyOne = async ([pageid, edit]: [string, CategoryRedirectEdit]) => {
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
					({ content } = updated);
					rewrites.push(rewrite);
				}
			}
			if (content !== latestContent) {
				await submit({ content, revid: revision.revid, rewrites });
			}
		} catch (error) {
			if (warnPageProtection(error, label) || warnRestrictedPageRead(error, label)) {
				return;
			}
			if (isEditConflict(error)) {
				console.warn(`${label} 跳过: 重试时再次发生编辑冲突`);
				return;
			}
			const reason = error instanceof Error ? error.message : String(error);
			recordWriteFailure(label, reason);
			console.error(`${label} 编辑失败:`, reason);
			process.exitCode = 1;
		}
	};

	const entries = Object.entries(edits);
	await mapLimit(entries.filter(([, edit]) => !edit.expectedTitle), concurrency, applyOne);
	const guarded = entries.filter(([, edit]) => edit.expectedTitle);
	// A move can leave baserevid unchanged. Recheck only edits that actually
	// rewrote a title-dependent parameter, in batches immediately before saving.
	for (const pageids of splitAndJoin(guarded.map(([pageid]) => pageid), 50)) {
		try {
			const { data } = await queryWithRetry<{
				query?: { pages?: Record<string, CategoryRedirectMember> | CategoryRedirectMember[] };
			}>(api, {
				action: 'query',
				pageids,
				prop: 'info',
			}, { label: `${site} 核对分类重定向编辑页名` });
			const current = new Map(Object.values(data?.query?.pages ?? {}).map(({ pageid, title }) => [pageid, title]));
			const safe = pageids.split('|').flatMap((pageid): Array<[string, CategoryRedirectEdit]> => {
				const edit = edits[Number(pageid)];
				if (current.get(Number(pageid)) === edit.expectedTitle) {
					return [ [pageid, edit] ];
				}
				console.warn(`${site} ${pageid} 跳过: 页名已变化或无法确认`);
				return [];
			});
			await mapLimit(safe, concurrency, applyOne);
		} catch (error) {
			console.error(`${site} 核对页名失败:`, error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	}
}
