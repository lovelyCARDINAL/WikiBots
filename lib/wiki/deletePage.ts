import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { isFatalWikiAccessError } from '#lib/api/mediaWikiApi.ts';
import { withReadablePage } from '#lib/api/pageReadProtection.ts';
import { assertEditSuccess, safePostWithToken, throwWriteApiErrors } from '#lib/api/retry.ts';
import type { MwPageContentResponse, MwQueryResponse } from '#lib/types/mediawiki.d.ts';

const deleteRightsCache = new WeakMap<MediaWikiApi, Promise<boolean>>();
const DELETE_DENIAL_CODES = new Set(['permissiondenied', 'cantdelete', 'cannotdelete']);

/**
 * Check whether the current API session holds the MediaWiki `delete` user right,
 * caching the lookup per API instance.
 */
export function hasDeleteRight(api: MediaWikiApi): Promise<boolean> {
	let cached = deleteRightsCache.get(api);
	if (!cached) {
		cached = typeof api.post === 'function'
			? api.post<MwQueryResponse<{ userinfo?: { rights?: string[] } }>>(
				{ action: 'query', meta: 'userinfo', uiprop: 'rights' },
				{ retry: 15 },
			).then(({ data }) => {
				const rights = data?.query?.userinfo?.rights;
				return Array.isArray(rights) && rights.includes('delete');
			}).catch((error: unknown) => {
				if (isFatalWikiAccessError(error)) {
					deleteRightsCache.delete(api);
					throw error;
				}
				return false;
			})
			: Promise.resolve(false);
		deleteRightsCache.set(api, cached);
	}
	return cached;
}

export interface SaveOrDeleteTalkPageOptions {
	title: string;
	content: string;
	baseRevisionId?: number;
	allowDelete?: boolean;
	summary: string;
	deleteReason?: string;
	minor?: boolean;
	tags?: string | null;
	signal?: AbortSignal;
}

async function tryDeleteTalkPage(api: MediaWikiApi, title: string, reason: string, tags?: string | null, signal?: AbortSignal): Promise<{ deleted: true; alreadyMissing?: true } | undefined> {
	const params: MwApiParams = { action: 'delete', title, reason, watchlist: 'nochange' };
	if (tags) {
		params.tags = tags;
	}
	try {
		signal?.throwIfAborted();
		const { data } = await api.postWithToken<{ delete?: { title?: string } }>('csrf', params, { retry: 25, signal });
		throwWriteApiErrors(data);
		if (!data?.delete?.title) {
			throw new Error(`Could not confirm deletion of ${title}`);
		}
		console.log(JSON.stringify(data));
		return { deleted: true };
	} catch (error) {
		if (!MediaWikiApiError.is(error) || !error.errors.length) {
			throw error;
		}
		if (error.errors.every(({ code }) => code === 'missingtitle')) {
			return { deleted: true, alreadyMissing: true };
		}
		if (!error.errors.every(({ code }) => DELETE_DENIAL_CODES.has(code))) {
			throw error;
		}
		console.warn(`无法删除空白讨论页 ${title}，改为清空:`, error.message);
		return undefined;
	}
}

/**
 * Save updated talk-page wikitext, or delete the talk page when clearing it leaves
 * nothing behind and the current account can delete pages. Falls back to blanking on a
 * delete-permission denial, but propagates page protection without a second write.
 */
export async function saveOrDeleteTalkPage(
	api: MediaWikiApi,
	{
		title,
		content,
		baseRevisionId,
		allowDelete = false,
		summary,
		deleteReason = summary,
		minor = true,
		tags,
		signal,
	}: SaveOrDeleteTalkPageOptions,
): Promise<{ deleted: boolean; alreadyMissing?: true }> {
	signal?.throwIfAborted();
	if (allowDelete && baseRevisionId !== undefined && !content.trim() && await hasDeleteRight(api)) {
		const deleted = await tryDeleteTalkPage(api, title, deleteReason, tags, signal);
		if (deleted) {
			return deleted;
		}
	}

	const params: MwApiParams = {
		action: 'edit',
		title,
		text: content,
		summary,
		bot: true,
		minor,
		watchlist: 'nochange',
		// A blank edit can be guarded by revision ID even when the notice was the only content.
		...baseRevisionId === undefined ? { createonly: true } : { baserevid: baseRevisionId, nocreate: true },
	};
	if (tags) {
		params.tags = tags;
	}
	signal?.throwIfAborted();
	const { data } = await api.postWithToken('csrf', params, { retry: 25, signal });
	assertEditSuccess(data);
	console.log(JSON.stringify(data));
	return { deleted: false };
}

/**
 * Remove a deletion-request template from a page that cannot be auto-deleted.
 */
export async function removeDeletionTemplate(api: MediaWikiApi, pageid: number, templatePattern: RegExp): Promise<void> {
	const response = await withReadablePage(`pageid=${pageid}`, () => api.post<MwPageContentResponse>({
		prop: 'revisions',
		pageids: pageid,
		rvprop: 'content',
	}, {
		retry: 15,
	}));
	if (!response) {
		return;
	}
	const { data } = response;
	const content = data?.query?.pages?.[0]?.revisions?.[0]?.content;
	if (content === undefined) {
		return;
	}
	const wikitext = content.replaceAll(templatePattern, '');
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		pageid,
		tags: 'Bot',
		watchlist: 'nochange',
		text: wikitext,
		minor: true,
		bot: true,
		summary: '无法自动删除，请至[[萌娘百科_talk:讨论版/操作申请]]提请维护人员删除。',
	}, {
		retry: 50,
	});
}

/**
 * Delete a page by page ID with the given reason.
 */
export async function deletePageById(api: MediaWikiApi, pageid: number, reason: string): Promise<void> {
	await safePostWithToken(api, 'csrf', {
		action: 'delete',
		pageid,
		reason,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		retry: 50,
	});
}
