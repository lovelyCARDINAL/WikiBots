import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import type { GadgetMessageSite, GadgetPage, MissingGadgetMessages } from './interface-messages-maintenance.ts';
import { interfaceMessageSuffixes } from './interface-messages.ts';

const messagePrefixes = {
	warn: 'Abusefilter-warning-',
	disallow: 'Abusefilter-disallowed-',
} as const;
export const filterMessageNoticeOwner = 'abuse-filter-messages-maintenance';

export interface AbuseFilterStatus {
	id: number;
	description: string;
	actions: string | string[];
	deleted?: boolean | '';
}

export type FilterMessagePages = Record<GadgetMessageSite, GadgetPage[]>;

function isFilterStatus(filter: AbuseFilterStatus): boolean {
	return Boolean(filter && Number.isSafeInteger(filter.id) && filter.id > 0
		&& typeof filter.description === 'string'
		&& (typeof filter.actions === 'string' || Array.isArray(filter.actions) && filter.actions.every((action) => typeof action === 'string'))
		&& (filter.deleted === undefined || filter.deleted === '' || typeof filter.deleted === 'boolean'));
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
		maxage: 0,
		smaxage: 0,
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

const messageTitlePattern = /^MediaWiki:Abusefilter-(?:warning|disallowed)-([1-9][0-9]*)(?:\/[^\n]+)?$/;

export async function readFilterMessagePages(api: MediaWikiApi): Promise<GadgetPage[]> {
	const pages: GadgetPage[] = [];
	for (const prefix of Object.values(messagePrefixes)) {
		for await (const { query, warnings } of paginate<{ query?: { allpages: GadgetPage[] } }>(api, {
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
	missing: Map<string, MissingGadgetMessages>;
	unused: Array<GadgetPage & { site: GadgetMessageSite; filterId: number }>;
} {
	const deleted = new Set(filters.filter(isDeletedFilter).map(({ id }) => id));
	const present = {
		zh: new Set(pages.zh.map(({ title }) => title)),
		commons: new Set(pages.commons.map(({ title }) => title)),
	};
	const missing = new Map<string, MissingGadgetMessages>();
	for (const filter of filters) {
		if (deleted.has(filter.id)) {
			continue;
		}
		const site = filter.description.startsWith('【共享站】') ? 'commons' : 'zh';
		const actions = new Set(Array.isArray(filter.actions) ? filter.actions : filter.actions.split(','));
		for (const [action, prefix] of Object.entries(messagePrefixes)) {
			if (actions.has(action)) {
				const root = `MediaWiki:${prefix}${filter.id}`;
				const absent = interfaceMessageSuffixes.map((suffix) => root + suffix).filter((title) => !present[site].has(title));
				if (absent.length) {
					missing.set(root, { [site]: absent });
				}
			}
		}
	}

	const sites = ['zh', 'commons'] as const;
	const unused = sites.flatMap((site) => pages[site].flatMap((page) => {
		const filterId = Number(messageTitlePattern.exec(page.title)?.[1]);
		return deleted.has(filterId) ? [{ ...page, site, filterId }] : [];
	}));
	return { missing, unused };
}
