import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { saveOrDeleteTalkPage } from '#lib/wiki/deletePage.ts';
import {
	gadgetMessageNoticeTemplate, gadgetMessageSites, messagePrefix, planGadgetMessages, readGadgetMessagePages,
	updateGadgetMessageNotice, type GadgetPage, type MissingGadgetMessages,
} from './lib/interface-messages-maintenance.ts';
import { readGadgetNamesBySite } from './lib/interface-messages.ts';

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

async function readNoticedRoots(zh: MediaWikiApi): Promise<string[]> {
	const roots: string[] = [];
	for await (const { query } of paginate<{ query?: { embeddedin: Array<{ title: string }> } }>(zh, {
		list: 'embeddedin',
		eititle: gadgetMessageNoticeTemplate,
		einamespace: 9,
		eilimit: 'max',
	})) {
		if (!Array.isArray(query?.embeddedin)) {
			throw new Error('无法核对已有的缺失消息提醒');
		}
		for (const { title } of query.embeddedin) {
			const name = /^[^:]+:Gadget-([\w. -]+)$/.exec(title)?.[1];
			if (name) {
				roots.push(messagePrefix + name);
			}
		}
	}
	return roots;
}

export async function notifyGadgetMessage(zh: MediaWikiApi, root: string, missing: MissingGadgetMessages, owner?: string): Promise<void> {
	const title = root.replace(/^MediaWiki:/, 'MediaWiki talk:');
	const { data } = await zh.post<{
		query?: { pages: Array<{
			missing?: boolean;
			redirect?: boolean;
			lastrevid?: number;
			revisions?: Array<{ slots?: { main?: { content?: string } } }>;
		}> };
	}>({ titles: title, prop: 'info|revisions', rvprop: 'content', rvslots: 'main', formatversion: 2 });
	const talk = data.query?.pages?.[0];
	const content = talk?.missing ? '' : talk?.revisions?.[0]?.slots?.main?.content;
	if (data.warnings || !talk || talk.redirect || typeof content !== 'string' || !talk.missing && !talk.lastrevid) {
		console.warn(`无法核对讨论页，跳过提醒：${title}`);
		return;
	}
	const text = updateGadgetMessageNotice(content, missing, owner);
	if (text === content) {
		return;
	}
	const resolved = Object.keys(missing).length === 0;
	await saveOrDeleteTalkPage(zh, {
		title,
		content: text,
		baseRevisionId: talk.missing ? undefined : talk.lastrevid,
		allowDelete: resolved && owner === undefined,
		summary: resolved ? '移除已处理的缺失界面消息提醒' : '更新缺失界面消息提醒',
		deleteReason: '界面消息已补齐，移除提醒并删除空白讨论页',
		tags: 'Bot',
	});
}

async function removeMessage(api: MediaWikiApi, { pageid, title }: GadgetPage): Promise<void> {
	const { data } = await api.post<{
		query?: { pages: Array<{ pageid?: number; title: string; contentmodel?: string }> };
	}>({ pageids: pageid, prop: 'info', formatversion: 2 });
	const current = data.query?.pages[0];
	if (current?.title !== title || current.pageid !== pageid || current.contentmodel !== 'wikitext') {
		return;
	}
	await safePostWithToken(api, 'csrf', {
		action: 'delete',
		pageid,
		reason: '清理界管库和站内均未定义的小工具界面消息',
		watchlist: 'nochange',
	}, { required: true, retry: 1 });
}

async function main(): Promise<void> {
	const repo = process.argv[2] || 'interface-source';
	const defined = await readGadgetNamesBySite(repo, process.env.INTERFACE_GADGET_NAMES);
	if (gadgetMessageSites.some((site) => !defined[site].length)) {
		throw new Error('界管库缺少中文站或共享站的小工具定义');
	}
	const plans = await Promise.all(gadgetMessageSites.map(async (site) => {
		const api = await createAndLogin(site === 'zh' ? 'zh' : 'cm', 'abot');
		const [pages, live] = await Promise.all([readGadgetMessagePages(api), readActiveGadgets(api)]);
		return { site, api, ...planGadgetMessages(defined[site], live, pages) };
	}));
	const notices = new Map<string, MissingGadgetMessages>();
	for (const { site, missing } of plans) {
		for (const [title, variants] of missing) {
			const notice = notices.get(title) ?? {};
			notice[site] = variants;
			notices.set(title, notice);
		}
	}
	const zh = plans[0].api;
	for (const title of await readNoticedRoots(zh)) {
		if (!notices.has(title)) {
			notices.set(title, {});
		}
	}
	for (const [title, missing] of notices) {
		await notifyGadgetMessage(zh, title, missing);
	}
	for (const { api, unused, site } of plans) {
		console.info(`${site}：${unused.length} 个废弃消息候选`);
		for (const page of unused) {
			await removeMessage(api, page);
		}
	}
}

if (import.meta.main) {
	await runTask('Gadgets/messageMaintenance', main);
}
