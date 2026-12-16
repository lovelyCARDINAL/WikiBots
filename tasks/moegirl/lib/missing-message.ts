import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { recordPageChange, type PageChangeReport } from '#lib/runtime/wikiWriteSummary.ts';
import { saveOrDeleteTalkPage } from '#lib/wiki/deletePage.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

export interface MessagePage {
	pageid: number;
	title: string;
}

export const missingMessageTemplate = 'Template:Missing message';
export const messageSites = ['zh', 'commons'] as const;
export type MessageSite = (typeof messageSites)[number];
export type MissingMessages = Partial<Record<MessageSite, string[]>>;

export const messagePageChangeReport = {
	title: '界面消息维护报告',
	siteUrls: { zh: 'https://mzh.moegirl.org.cn', commons: 'https://commons.moegirl.org.cn' },
} satisfies PageChangeReport;

export async function readMissingMessageRoots(zh: MediaWikiApi, matches: RegExp): Promise<Set<string>> {
	const roots = new Set<string>();
	for await (const { query, warnings } of paginate<{ query?: { embeddedin: Array<{ title: string }> } }>(zh, {
		list: 'embeddedin',
		eititle: missingMessageTemplate,
		einamespace: 9,
		eilimit: 'max',
		formatversion: 2,
	})) {
		if (warnings || !Array.isArray(query?.embeddedin)) {
			throw new Error('未能完整读取缺失消息提醒');
		}
		for (const { title } of query.embeddedin) {
			const colon = title.indexOf(':');
			const name = title.slice(colon + 1);
			if (colon !== -1 && matches.test(name)) {
				roots.add(`MediaWiki:${name}`);
			}
		}
	}
	return roots;
}

export function updateMissingMessageNotice(content: string, missing: MissingMessages, owner: string): string {
	const args = messageSites.flatMap((site) => {
		const pages = missing[site];
		if (!pages?.length) {
			return [];
		}
		const links = pages.map((page) => `[[:${site === 'commons' ? 'cm:' : ''}${page}|${page}]]`);
		return [`|${site}=${links.join('、')}`];
	});
	const root = Parser.parse(content);
	const [notice] = root.querySelectorAll<TranscludeToken>('template').filter((token) => token.parentNode === root && Parser.normalizeTitle(token.name, 10).main === missingMessageTemplate.slice('Template:'.length)
		&& token.getValue('bot')?.trim() === owner);
	const block = args.length ? `{{${missingMessageTemplate.slice('Template:'.length)}|bot=${owner}${args.join('')}}}` : '';
	if (!notice) {
		return block && content ? `${block}\n${content}` : block || content;
	}
	if (block) {
		notice.replaceWith(block);
	} else {
		const prev = notice.previousSibling;
		const next = notice.nextSibling;
		if ((!prev || prev.type === 'text' && /\n$/.test(prev.data))
			&& next?.type === 'text' && next.data.startsWith('\n')) {
			next.replaceData(next.data.slice(1));
		}
		notice.remove();
	}
	return root.toString();
}

export async function syncMissingMessageNotice(
	zh: MediaWikiApi, root: string, missing: MissingMessages,
	{ owner }: { owner: string },
): Promise<void> {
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
	const text = updateMissingMessageNotice(content, missing, owner);
	if (text === content) {
		return;
	}
	const resolved = Object.keys(missing).length === 0;
	const { deleted, alreadyMissing } = await saveOrDeleteTalkPage(zh, {
		title,
		content: text,
		baseRevisionId: talk.missing ? undefined : talk.lastrevid,
		allowDelete: resolved,
		summary: resolved ? '移除已处理的缺失界面消息提醒' : '更新缺失界面消息提醒',
		deleteReason: '界面消息已补齐，移除提醒并删除空白讨论页',
		tags: 'Bot',
	});
	if (deleted && !alreadyMissing) {
		recordPageChange('deleted', 'zh', title);
	} else if (!deleted && talk.missing) {
		recordPageChange('created', 'zh', title);
	}
}
