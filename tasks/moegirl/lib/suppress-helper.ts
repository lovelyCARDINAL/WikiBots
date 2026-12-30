import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import logger from '#lib/runtime/logger.ts';

export { hideAbuseLog, hideAbuseLogIds } from './suppress-abuse-logs.ts';
export { hidePages } from './suppress-user-pages.ts';

const avatarDeletionReason = '被隐藏的用户';

export async function queryLogs(api: MediaWikiApi, leaction: string, leend: string, lestart: string): Promise<string[]> {
	const titles = new Set<string>();
	for await (const data of paginate(api, { list: 'logevents', leprop: 'title', leaction, lestart, leend, lelimit: 'max' })) {
		for (const { title } of data.query?.logevents ?? []) {
			if (typeof title === 'string') {
				titles.add(title);
			}
		}
	}
	return [...titles];
}

export async function queryAvatarDeletionLogs(api: MediaWikiApi, actor: string, leend: string, lestart: string): Promise<number[]> {
	const ids = new Set<number>();
	for await (const data of paginate(api, {
		list: 'logevents', leprop: 'ids|comment', leaction: 'avatar/delete', leuser: actor, lestart, leend, lelimit: 'max',
	})) {
		if (!Array.isArray(data.query?.logevents)) {
			throw new Error('Unconfirmed avatar log query response');
		}
		for (const { logid, comment, suppressed } of data.query.logevents) {
			if (!suppressed && comment === avatarDeletionReason) {
				if (typeof logid !== 'number' || !Number.isSafeInteger(logid) || logid <= 0) {
					throw new Error('Missing avatar deletion log ID');
				}
				ids.add(logid);
			}
		}
	}
	return [...ids];
}

export function assertSuppressedLogIds(
	data: { revisiondelete?: { items?: Array<{ id: number }> } },
	requestedIds: string,
): void {
	const expected = new Set(requestedIds.split('|').map(Number));
	const returned = new Set(data.revisiondelete?.items?.map(({ id }) => id));
	if (returned.size !== expected.size || [...expected].some((id) => !returned.has(id))) {
		throw new Error('Suppression response did not confirm the requested log set');
	}
}

export const deleteAvatar = async (cmapi: MediaWikiApi, username: string): Promise<void> => {
	try {
		await cmapi.post({
			action: 'avatardelete',
			username,
			reason: avatarDeletionReason,
		}, { retry: 50 });
	} catch (error) {
		if (MediaWikiApiError.is(error) && error.errors.every(({ code }) => code === 'viewavatar-noavatar')) {
			return;
		}
		throw error;
	}
};

interface RevisionSuppressionResult {
	revisiondelete?: { items?: Array<{ status?: string }> };
}

/** No target IDs: revisiondelete returns the IDs it acted on, not the new oversight log ID. */
export function logRevisionSuppressionCounts(data: RevisionSuppressionResult | undefined, attempted: number): void {
	const confirmed = data?.revisiondelete?.items?.filter(({ status }) => status === 'Success').length ?? 0;
	logger.info(`监督日志隐藏：尝试 ${attempted} 条，确认成功 ${confirmed} 条，未确认 ${Math.max(0, attempted - confirmed)} 条`);
}
