import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { literalFieldValue, readParameterFields, replaceLiteralField } from '#lib/wiki/categoryParameters.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

const navSelector = 'template:regex("name, /^Template:(?:Navbox(?:_with_collapsible_groups|_with_columns)?|大家族(?:模板)?)$/i"), magic-word#invoke[module=Module:Nav]';

const searchQueries = [
	'hastemplate:"navbox" insource:"name" insource:"navbox"',
	'insource:"invoke:nav" insource:"name"',
	'hastemplate:"大家族" insource:"name" insource:"大家族"',
];

/** Keep the last effective name and remove earlier duplicates, even when the name itself cannot be rewritten. */
function rewriteNavboxName(navbox: TranscludeToken, normalizedTitle: string, titleValue: string): boolean {
	const args = navbox.getAllArgs().filter((arg) => !arg.anon && arg.name === 'name');
	// Only the last occurrence of a named parameter takes effect in MediaWiki.
	const arg = args.pop();
	if (!arg) {
		return false;
	}
	for (const duplicate of args) {
		duplicate.remove();
	}
	const [field] = readParameterFields(arg);
	const original = literalFieldValue(field);
	const name = original?.trim();
	if (original !== undefined && name) {
		const oldTitle = Parser.normalizeTitle(`Template:${name}`);
		if (oldTitle.valid && oldTitle.fragment === undefined && oldTitle.getTitle() !== normalizedTitle) {
			arg.setValue(replaceLiteralField(field, original, titleValue, false));
			return true;
		}
	}
	return args.length > 0;
}

export function planMoegirlNavboxName(content: string, title: string): { text: string; count: number } | undefined {
	Parser.config = 'moegirl';
	if (!title.startsWith('Template:')) {
		return;
	}
	const titleValue = title.slice('Template:'.length);
	if (!titleValue || /[{}<>|[\]&#\r\n]/.test(titleValue) || titleValue.includes("''")) {
		return;
	}
	const wikitext = Parser.parse(content, true);
	if (wikitext.toString() !== content) {
		return;
	}
	const normalizedTitle = Parser.normalizeTitle(title).getTitle();
	let count = 0;
	for (const navbox of wikitext.querySelectorAll<TranscludeToken>(navSelector)) {
		if (navbox.getRootNode() !== wikitext) {
			continue;
		}
		count += Number(rewriteNavboxName(navbox, normalizedTitle, titleValue));
	}
	const text = wikitext.toString();
	return text === content ? undefined : { text, count };
}

export async function discoverMoegirlNavboxPages(api: MediaWikiApi): Promise<number[]> {
	const search = await Promise.all(searchQueries.map(async (srsearch) => {
		const pageids: number[] = [];
		for await (const data of paginate<{ query?: { search?: Array<{ title: string; pageid: number }> } }>(api, {
			list: 'search',
			srsearch,
			srnamespace: '10',
			srlimit: 'max',
			srinfo: '',
			srprop: '',
		}, { retry: 25 })) {
			if (!Array.isArray(data.query?.search)) {
				throw new Error('萌百未返回完整的 Navbox 搜索结果');
			}
			for (const { title, pageid } of data.query.search) {
				if (Number.isSafeInteger(pageid) && pageid > 0 && !/Template:(?:Navbox|大家族|沙盒|Sandbox)|\/doc/.test(title)) {
					pageids.push(pageid);
				}
			}
		}
		return pageids;
	}));
	return [...new Set(search.flat())];
}

type NavboxPage = { ns: number; title: string; redirect?: boolean; revisions?: Array<{ revid: number; content?: string }> };

async function readMoegirlNavboxBatch(api: MediaWikiApi, pageids: string | number[]): Promise<NavboxPage[]> {
	const pages: NavboxPage[] = [];
	for await (const data of paginateReadableRevisions<{ query?: { pages?: NavboxPage[] } }>(api, {
		prop: 'info|revisions',
		pageids: typeof pageids === 'string' ? pageids : pageids.map(String),
		rvprop: 'ids|content',
	}, { retry: 25 })) {
		if (data.warnings || !Array.isArray(data.query?.pages)) {
			throw new Error('萌百未返回完整的 Navbox 最新修订');
		}
		pages.push(...data.query.pages);
	}
	return pages;
}

async function applyMoegirlNavboxPage(api: MediaWikiApi, { ns, title, redirect, revisions }: NavboxPage): Promise<void> {
	const revision = revisions?.[0];
	if (ns !== 10 || redirect || !revision?.revid || typeof revision.content !== 'string') {
		return;
	}
	const { content, revid } = revision;
	const plan = planMoegirlNavboxName(content, title);
	if (plan) {
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			title,
			text: plan.text,
			baserevid: revid,
			nocreate: true,
			bot: true,
			tags: 'Bot',
			watchlist: 'nochange',
			summary: `修复Navbox模板name参数${plan.count > 1 ? `：共${plan.count}个导航模板` : ''}`,
		}, {
			retry: 50,
		});
	}
}

export async function applyMoegirlNavboxBatch(api: MediaWikiApi, pageids: string | number[]): Promise<void> {
	const pages = await readMoegirlNavboxBatch(api, pageids);
	await mapLimit(pages, 5, (page) => applyMoegirlNavboxPage(api, page));
}
