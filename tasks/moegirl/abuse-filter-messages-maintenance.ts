import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { hasDeleteRight } from '#lib/wiki/deletePage.ts';
import { notifyGadgetMessage } from './interface-messages-maintenance.ts';
import { filterMessageNoticeOwner, isDeletedFilter, planFilterMessages, readFilterMessagePages, readFilterStatuses } from './lib/abuse-filter-messages.ts';
import { gadgetMessageNoticeTemplate, type GadgetPage } from './lib/interface-messages-maintenance.ts';

async function readNoticedRoots(zh: MediaWikiApi): Promise<Set<string>> {
	const roots = new Set<string>();
	for await (const { query, warnings } of paginate<{ query?: { embeddedin: Array<{ title: string }> } }>(zh, {
		list: 'embeddedin',
		eititle: gadgetMessageNoticeTemplate,
		einamespace: 9,
		eilimit: 'max',
		formatversion: 2,
	})) {
		if (warnings || !Array.isArray(query?.embeddedin)) {
			throw new Error('未能完整读取缺失消息提醒');
		}
		for (const { title } of query.embeddedin) {
			const name = /^[^:]+:(Abusefilter-(?:warning|disallowed)-[1-9][0-9]*)$/.exec(title)?.[1];
			if (name) {
				roots.add(`MediaWiki:${name}`);
			}
		}
	}
	return roots;
}

async function deleteMessage(zh: MediaWikiApi, api: MediaWikiApi, { pageid, title }: GadgetPage, filterId: number): Promise<void> {
	const { data } = await api.post<{
		query?: { pages: Array<{ pageid?: number; title?: string; missing?: boolean }> };
	}>({ pageids: pageid, prop: 'info', formatversion: 2, maxage: 0, smaxage: 0 });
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
}

export async function maintainFilterMessages(zh: MediaWikiApi, commons: MediaWikiApi, apply: boolean): Promise<void> {
	const [filters, zhPages, commonsPages, noticed] = await Promise.all([
		readFilterStatuses(zh), readFilterMessagePages(zh), readFilterMessagePages(commons), readNoticedRoots(zh),
	]);
	if (!filters.length) {
		throw new Error('中文站过滤器列表为空；不进行任何写入');
	}
	const { missing, unused } = planFilterMessages(filters, { zh: zhPages, commons: commonsPages });
	for (const [title, variants] of missing) {
		console.info(`${title} 缺少：${Object.entries(variants).map(([site, titles]) => `${site}: ${titles.join('、')}`).join('；')}`);
	}
	for (const { title, site } of unused) {
		console.info(`${site} 待清理：${title}`);
	}
	if (!apply) {
		console.info('仅预览，未修改任何页面。');
		return;
	}
	const apis = { zh, commons };
	for (const site of new Set(unused.map((page) => page.site))) {
		if (!await hasDeleteRight(apis[site])) {
			throw new Error(`${site} 缺少删除权限；不进行任何写入`);
		}
	}
	for (const root of new Set([...missing.keys(), ...noticed])) {
		await notifyGadgetMessage(zh, root, missing.get(root) ?? {}, filterMessageNoticeOwner);
	}
	for (const page of unused) {
		await deleteMessage(zh, apis[page.site], page, page.filterId);
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	if (args.some((arg) => arg !== '--apply')) {
		throw new Error('仅支持 --apply；不带参数只预览，不写入');
	}
	const [zh, commons] = await Promise.all([createAndLogin('zh', 'abot'), createAndLogin('cm', 'abot')]);
	await maintainFilterMessages(zh, commons, args.includes('--apply'));
}

if (import.meta.main) {
	await runTask('AbuseFilter/messageMaintenance', main);
}
