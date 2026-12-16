import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { recordPageChange } from '#lib/runtime/wikiWriteSummary.ts';
import { hasDeleteRight } from '#lib/wiki/deletePage.ts';
import { filterMessageNoticeOwner, filterMessageRootPattern, isDeletedFilter, planFilterMessages, readFilterMessagePages, readFilterStatuses } from './lib/abuse-filter-messages.ts';
import { messagePageChangeReport, readMissingMessageRoots, syncMissingMessageNotice, type MessagePage, type MessageSite } from './lib/missing-message.ts';

async function deleteMessage(zh: MediaWikiApi, api: MediaWikiApi, { pageid, title, site, filterId }: MessagePage & { site: MessageSite; filterId: number }): Promise<void> {
	const { data } = await api.post<{
		query?: { pages: Array<{ pageid?: number; title?: string; missing?: boolean }> };
	}>({ pageids: pageid, prop: 'info', formatversion: 2 });
	const page = data.query?.pages?.[0];
	if (data.warnings || !page) {
		throw new Error('未能核对候选消息页面');
	}
	if (page.pageid !== pageid || page.title !== title || page.missing) {
		return;
	}
	const [filter] = await readFilterStatuses(zh, filterId);
	if (!filter || !isDeletedFilter(filter)) {
		console.warn(`过滤器 #${filterId} 不再标记为已删除，跳过 ${title}`);
		return;
	}
	const result = await safePostWithToken<{ delete?: { title?: string } }>(api, 'csrf', {
		action: 'delete',
		pageid,
		reason: `清理已删除的滥用过滤器 #${filterId} 的界面消息`,
		watchlist: 'nochange',
	}, { required: true, retry: 1 });
	if (result?.data.delete?.title !== title) {
		throw new Error(`无法确认消息已删除：${title}`);
	}
	recordPageChange('deleted', site, title);
}

export async function maintainFilterMessages(zh: MediaWikiApi, commons: MediaWikiApi): Promise<void> {
	const [filters, zhPages, commonsPages, noticed] = await Promise.all([
		readFilterStatuses(zh), readFilterMessagePages(zh), readFilterMessagePages(commons), readMissingMessageRoots(zh, filterMessageRootPattern),
	]);
	if (!filters.length) {
		throw new Error('中文站过滤器列表为空；不进行任何写入');
	}
	const { missing, unused } = planFilterMessages(filters, { zh: zhPages, commons: commonsPages });
	const apis = { zh, commons };
	for (const site of new Set(unused.map((page) => page.site))) {
		if (!await hasDeleteRight(apis[site])) {
			throw new Error(`${site} 缺少删除权限；不进行任何写入`);
		}
	}
	for (const root of new Set([...missing.keys(), ...noticed])) {
		await syncMissingMessageNotice(zh, root, missing.get(root) ?? {}, { owner: filterMessageNoticeOwner });
	}
	for (const page of unused) {
		await deleteMessage(zh, apis[page.site], page);
	}
}

async function main(): Promise<void> {
	const [zh, commons] = await Promise.all([createAndLogin('zh', 'abot'), createAndLogin('cm', 'abot')]);
	await maintainFilterMessages(zh, commons);
}

if (import.meta.main) {
	await runTask('AbuseFilter/messageMaintenance', main, { pageChanges: messagePageChangeReport });
}
