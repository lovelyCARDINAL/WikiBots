import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { interfaceMessageSuffixes } from './interface-messages.ts';
import type { MessagePage } from './missing-message.ts';

export const messagePrefix = 'MediaWiki:Gadget-';
const canonicalTitle = (title: string) => title.replaceAll('_', ' ').replace(/ +/g, ' ');
const messageTitlePattern = /^MediaWiki:Gadget-([\w. -]+)(\/[^/]+)?$/;

export async function readGadgetMessagePages(api: MediaWikiApi): Promise<MessagePage[]> {
	const pages: MessagePage[] = [];
	for await (const { query, warnings } of paginate<{ query?: { allpages: MessagePage[] } }>(api, {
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
	definedNames: readonly string[], liveNames: readonly string[], pages: readonly MessagePage[],
): { missing: Map<string, string[]>; unused: MessagePage[] } {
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
