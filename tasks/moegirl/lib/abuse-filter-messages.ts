import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { interfaceMessageSuffixes } from './interface-messages.ts';
import { messageSites, type MessageSite, type MessagePage, type MissingMessages } from './missing-message.ts';

const messagePrefixes = {
	warn: 'Abusefilter-warning-',
	disallow: 'Abusefilter-disallowed-',
} as const;
export const filterMessageNoticeOwner = 'abuse-filter-messages-maintenance';

export interface AbuseFilterStatus {
	id: number;
	description: string;
	actions: string | string[];
	enabled?: boolean | '';
	deleted?: boolean | '';
}

export type FilterMessagePages = Record<MessageSite, MessagePage[]>;

function isStatusFlag(flag: unknown): boolean {
	return flag === undefined || flag === '' || typeof flag === 'boolean';
}

function isFilterActions(actions: unknown): boolean {
	return typeof actions === 'string' || Array.isArray(actions) && actions.every((action) => typeof action === 'string');
}

function isFilterStatus(filter: AbuseFilterStatus): boolean {
	if (!filter || !Number.isSafeInteger(filter.id) || filter.id <= 0) {
		return false;
	}
	return typeof filter.description === 'string' && isFilterActions(filter.actions)
		&& isStatusFlag(filter.enabled) && isStatusFlag(filter.deleted);
}

export function isDeletedFilter({ deleted }: AbuseFilterStatus): boolean {
	return deleted === '' || deleted === true;
}

export async function readFilterStatuses(api: MediaWikiApi, id?: number): Promise<AbuseFilterStatus[]> {
	const filters: AbuseFilterStatus[] = [];
	const seen = new Set<number>();
	for await (const { query, warnings } of paginate<{ query?: { abusefilters: AbuseFilterStatus[] } }>(api, {
		list: 'abusefilters',
		abfprop: 'id|description|actions|status',
		abflimit: 'max',
		formatversion: 2,
		...id === undefined ? {} : { abfstartid: id, abfendid: id },
	})) {
		if (warnings || !Array.isArray(query?.abusefilters)) {
			throw new Error('未能完整读取中文站过滤器状态');
		}
		for (const filter of query.abusefilters) {
			if (!isFilterStatus(filter) || seen.has(filter.id) || id !== undefined && filter.id !== id) {
				throw new Error('过滤器状态响应无效');
			}
			seen.add(filter.id);
			filters.push(filter);
		}
	}
	return filters;
}

// The site uses three digits for IDs below 100, without truncating higher IDs.
const messageRootSource = 'Abusefilter-(?:warning|disallowed)-(00[1-9]|0[1-9][0-9]|[1-9][0-9]{2,})';
export const filterMessageRootPattern = new RegExp(`^${messageRootSource}$`);
const messageTitlePattern = new RegExp(`^MediaWiki:${messageRootSource}(?:/[^\\n]+)?$`);

export async function readFilterMessagePages(api: MediaWikiApi): Promise<MessagePage[]> {
	const pages: MessagePage[] = [];
	for (const prefix of Object.values(messagePrefixes)) {
		for await (const { query, warnings } of paginate<{ query?: { allpages: MessagePage[] } }>(api, {
			list: 'allpages',
			apnamespace: 8,
			apprefix: prefix,
			aplimit: 'max',
			formatversion: 2,
		})) {
			if (warnings || !Array.isArray(query?.allpages) || query.allpages.some(({ title, pageid }) => !title.startsWith(`MediaWiki:${prefix}`) || !Number.isSafeInteger(pageid) || pageid <= 0)) {
				throw new Error('未能完整读取过滤器消息页面清单');
			}
			pages.push(...query.allpages);
		}
	}
	return pages;
}

export function planFilterMessages(filters: readonly AbuseFilterStatus[], pages: FilterMessagePages): {
	missing: Map<string, MissingMessages>;
	unused: Array<MessagePage & { site: MessageSite; filterId: number }>;
} {
	const deleted = new Set(filters.filter(isDeletedFilter).map(({ id }) => id));
	const present = {
		zh: new Set(pages.zh.map(({ title }) => title)),
		commons: new Set(pages.commons.map(({ title }) => title)),
	};
	const missing = new Map<string, MissingMessages>();
	for (const filter of filters) {
		if (deleted.has(filter.id) || filter.enabled !== true && filter.enabled !== '') {
			continue;
		}
		const site = filter.description.startsWith('【共享站】') ? 'commons' : 'zh';
		const actions = new Set(Array.isArray(filter.actions) ? filter.actions : filter.actions.split(','));
		for (const [action, prefix] of Object.entries(messagePrefixes)) {
			if (actions.has(action)) {
				const root = `MediaWiki:${prefix}${filter.id.toString().padStart(3, '0')}`;
				const absent = interfaceMessageSuffixes.map((suffix) => root + suffix).filter((title) => !present[site].has(title));
				if (absent.length) {
					missing.set(root, { [site]: absent });
				}
			}
		}
	}

	const unused = messageSites.flatMap((site) => pages[site].flatMap((page) => {
		const filterId = Number(messageTitlePattern.exec(page.title)?.[1]);
		return deleted.has(filterId) ? [{ ...page, site, filterId }] : [];
	}));
	return { missing, unused };
}
