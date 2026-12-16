import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { recordPageChange } from '#lib/runtime/wikiWriteSummary.ts';
import { planGadgetMessages, readGadgetMessagePages } from './lib/interface-messages-maintenance.ts';
import { readGadgetNamesBySite } from './lib/interface-messages.ts';
import {
	messagePageChangeReport, messageSites, readMissingMessageRoots, syncMissingMessageNotice, type MessagePage, type MessageSite, type MissingMessages,
} from './lib/missing-message.ts';

const noticeOwner = 'interface-messages-maintenance';

async function readActiveGadgets(api: MediaWikiApi): Promise<string[]> {
	const { data } = await api.post<{ query?: { gadgets: Array<{ id: string }> } }>({
		list: 'gadgets',
		gaprop: 'id',
		formatversion: 2,
	});
	const gadgets = data.query?.gadgets;
	if (data.warnings || !gadgets?.length) {
		throw new Error('未能核对站内启用的小工具，未执行清理');
	}
	return gadgets.map(({ id }) => id);
}

async function removeMessage(api: MediaWikiApi, site: MessageSite, { pageid, title }: MessagePage): Promise<void> {
	const { data } = await api.post<{
		query?: { pages: Array<{ pageid?: number; title: string; contentmodel?: string }> };
	}>({ pageids: pageid, prop: 'info', formatversion: 2 });
	const current = data.query?.pages[0];
	if (current?.title !== title || current.pageid !== pageid || current.contentmodel !== 'wikitext') {
		return;
	}
	const result = await safePostWithToken<{ delete?: { title?: string } }>(api, 'csrf', {
		action: 'delete',
		pageid,
		reason: '清理界管库和站内均未定义的小工具界面消息',
		watchlist: 'nochange',
	}, { required: true, retry: 1 });
	if (result?.data.delete?.title === title) {
		recordPageChange('deleted', site, title);
	}
}

async function main(): Promise<void> {
	const repo = process.argv[2] || 'interface-source';
	const defined = await readGadgetNamesBySite(repo, process.env.INTERFACE_GADGET_NAMES);
	if (messageSites.some((site) => !defined[site].length)) {
		throw new Error('界管库缺少中文站或共享站的小工具定义');
	}
	const plans = await Promise.all(messageSites.map(async (site) => {
		const api = await createAndLogin(site === 'zh' ? 'zh' : 'cm', 'abot');
		const [pages, live] = await Promise.all([readGadgetMessagePages(api), readActiveGadgets(api)]);
		return { site, api, ...planGadgetMessages(defined[site], live, pages) };
	}));
	const notices = new Map<string, MissingMessages>();
	for (const { site, missing } of plans) {
		for (const [title, variants] of missing) {
			const notice = notices.get(title) ?? {};
			notice[site] = variants;
			notices.set(title, notice);
		}
	}
	const zh = plans[0].api;
	for (const title of await readMissingMessageRoots(zh, /^Gadget-[\w. -]+$/)) {
		if (!notices.has(title)) {
			notices.set(title, {});
		}
	}
	for (const [title, missing] of notices) {
		await syncMissingMessageNotice(zh, title, missing, { owner: noticeOwner });
	}
	for (const { api, unused, site } of plans) {
		console.info(`${site}：${unused.length} 个废弃消息候选`);
		for (const page of unused) {
			await removeMessage(api, site, page);
		}
	}
}

if (import.meta.main) {
	await runTask('Gadgets/messageMaintenance', main, { pageChanges: messagePageChangeReport });
}
