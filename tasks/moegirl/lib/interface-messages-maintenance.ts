import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { interfaceMessageSuffixes } from './interface-messages.ts';

export interface GadgetPage {
	pageid: number;
	title: string;
}

export const gadgetMessageNoticeTemplate = 'Template:Missing message';
export const gadgetNoticeOwner = 'interface-messages-maintenance';
const gadgetNoticeStart = `{{${gadgetMessageNoticeTemplate.slice('Template:'.length)}|bot=${gadgetNoticeOwner}`;
const createdPageMarker = '|page-created=1';

export const hasGadgetNoticeCreationMarker = (content: string): boolean => content.trimStart().startsWith(`${gadgetNoticeStart}${createdPageMarker}|`);
export const gadgetMessageSites = ['zh', 'commons'] as const;
export type GadgetMessageSite = (typeof gadgetMessageSites)[number];
export type MissingGadgetMessages = Partial<Record<GadgetMessageSite, string[]>>;

export const messagePrefix = 'MediaWiki:Gadget-';
const canonicalTitle = (title: string) => title.replaceAll('_', ' ').replace(/ +/g, ' ');
const messageTitlePattern = /^MediaWiki:Gadget-([\w. -]+)(\/[^/]+)?$/;

export async function readGadgetMessagePages(api: MediaWikiApi): Promise<GadgetPage[]> {
	const pages: GadgetPage[] = [];
	for await (const { query, warnings } of paginate<{ query?: { allpages: GadgetPage[] } }>(api, {
		list: 'allpages',
		apnamespace: 8,
		apprefix: 'Gadget-',
		aplimit: 'max',
		formatversion: 2,
	})) {
		if (warnings || !Array.isArray(query?.allpages)
			|| query.allpages.some(({ title, pageid }) => !title.startsWith(messagePrefix) || !Number.isSafeInteger(pageid) || pageid <= 0)) {
			throw new Error('未能完整读取 Gadget- 页面清单');
		}
		pages.push(...query.allpages);
	}
	return pages;
}

export function planGadgetMessages(
	definedNames: readonly string[], liveNames: readonly string[], pages: readonly GadgetPage[],
): { missing: Map<string, string[]>; unused: GadgetPage[] } {
	const root = (name: string) => canonicalTitle(messagePrefix + name);
	const defined = new Set(definedNames.map(root));
	const active = new Set([...defined, ...liveNames.map(root)]);
	const existing = new Set(pages.map(({ title }) => canonicalTitle(title)));
	const missing = new Map<string, string[]>();
	for (const title of defined) {
		const absent = interfaceMessageSuffixes.map((suffix) => title + suffix).filter((name) => !existing.has(name));
		if (absent.length) {
			missing.set(title, absent);
		}
	}
	const unused = pages.filter(({ title }) => {
		const match = messageTitlePattern.exec(title);
		return Boolean(match
			&& interfaceMessageSuffixes.includes(match[2] ?? '')
			&& !match[1].startsWith('section-')
			&& !/\.(?:js|css|json)$/i.test(match[1])
			&& !active.has(root(match[1])));
	});
	return { missing, unused };
}

export function updateGadgetMessageNotice(content: string, missing: MissingGadgetMessages, creating = false): string {
	const args = gadgetMessageSites.flatMap((site) => {
		const pages = missing[site];
		if (!pages?.length) {
			return [];
		}
		const links = pages.map((page) => `[[:${site === 'commons' ? 'cm:' : ''}${page}|${page}]]`);
		return [`|${site}=${links.join('、')}`];
	});
	const root = Parser.parse(content);
	const [notice] = root.querySelectorAll<TranscludeToken>('template').filter((token) => token.parentNode === root && Parser.normalizeTitle(token.name, 10).main === gadgetMessageNoticeTemplate.slice('Template:'.length)
		&& token.getValue('bot')?.trim() === gadgetNoticeOwner);
	const origin = creating || notice?.getValue('page-created')?.trim() === '1' ? createdPageMarker : '';
	const block = args.length ? `${gadgetNoticeStart}${origin}${args.join('')}}}` : '';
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
