import { load } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '../core/paginate.ts';
import { assertEditSuccess } from '../core/retry.ts';
import { buildRenameMap, detectSectionChanges, extractAnchors, normalizeAnchor, reduceSectionTitle } from './index.ts';

const SKIP_EDIT_NAMESPACES = new Set([8, 828]);

export function isEditableAnchorPage(title: string): boolean {
	return !SKIP_EDIT_NAMESPACES.has(Parser.normalizeTitle(title).ns);
}

export function getRequestedAnchorPage(argument?: string): string | undefined {
	const requested = argument?.trim();
	if (!requested) {
		return undefined;
	}
	const title = Parser.normalizeTitle(requested);
	if (!title.valid || title.interwiki || title.ns < 0 || title.fragment !== undefined) {
		throw new Error('Expected a single local page title without a section fragment.');
	}
	return title.title;
}

/**
 * Collect titles used in links and the redirect pages with a section target.
 */
export async function getTargetLinks(
	api: MediaWikiApi,
	title: string,
): Promise<{ titles: Set<string>; sectionRedirects: Set<string> }> {
	const titles = new Set([Parser.normalizeTitle(title).title]);
	const sectionRedirects = new Set<string>();
	for await (const data of paginate<{
		query?: { pages?: Record<string, { redirects?: Array<{ title: string; fragment?: string }> }> };
	}>(api, {
		prop: 'redirects',
		titles: title,
		rdprop: 'title|fragment',
		rdlimit: 'max',
	})) {
		for (const page of Object.values(data?.query?.pages || {})) {
			for (const rd of page.redirects || []) {
				if (rd.title) {
					const normalized = Parser.normalizeTitle(rd.title).title;
					titles.add(normalized);
					if (rd.fragment) {
						sectionRedirects.add(normalized);
					}
				}
			}
		}
	}
	return { titles, sectionRedirects };
}

export async function fetchPageRevision(
	api: MediaWikiApi,
	title: string,
	redirects = false,
): Promise<{ content?: string; revid?: number } | undefined> {
	const { data } = await api.post<{
		query?: { pages?: Record<string, { revisions?: Array<{ content?: string; revid?: number }> }> };
	}>({
		prop: 'revisions',
		titles: title,
		rvprop: 'ids|content',
		...redirects && { redirects: true },
	}, { retry: 15 });
	return Object.values(data?.query?.pages || {})[0]?.revisions?.[0];
}

export async function fetchPageContent(api: MediaWikiApi, title: string, redirects = false): Promise<string | undefined> {
	return (await fetchPageRevision(api, title, redirects))?.content;
}

export interface GetBacklinksResult {
	titles: string[];
	exceededLimit: boolean;
}

export async function getBacklinks(
	api: MediaWikiApi,
	targetTitles: Set<string>,
	options?: { namespaces?: string; maxBacklinks?: number; includeTitle?: (title: string) => boolean },
): Promise<GetBacklinksResult> {
	const backlinks = new Set<string>();
	const { namespaces, maxBacklinks, includeTitle } = options ?? {};
	for (const targetTitle of targetTitles) {
		for await (const data of paginate(api, {
			list: 'backlinks',
			bltitle: targetTitle,
			...namespaces !== undefined && { blnamespace: namespaces },
			blfilterredir: 'nonredirects',
			bllimit: 'max',
		})) {
			for (const item of data?.query?.backlinks || []) {
				if (item.title && (!includeTitle || includeTitle(item.title))) {
					backlinks.add(Parser.normalizeTitle(item.title).title);
					if (maxBacklinks !== undefined && backlinks.size > maxBacklinks) {
						return { titles: [], exceededLimit: true };
					}
				}
			}
		}
	}
	return { titles: [...backlinks], exceededLimit: false };
}

export interface PageAnchorState {
	renameMap: Map<string, string>;
	brokenAnchors: Map<string, number | undefined>;
	finalAnchors: Set<string>;
}

interface RevisionItem {
	revid?: number;
	timestamp: string;
	content: string;
}

const MAX_REVISIONS_SCAN = 200;

async function* fetchPageRevisions(
	api: MediaWikiApi,
	title: string,
	maxRevisions: number,
	sinceMs?: number,
): AsyncGenerator<RevisionItem> {
	let count = 0;
	for await (const data of paginate<{
		query?: { pages?: Record<string, { revisions?: Array<{ revid?: number; timestamp: string; content?: string }> }> };
	}>(api, {
		prop: 'revisions',
		titles: title,
		rvprop: 'ids|timestamp|content',
		rvlimit: '50',
		rvdir: 'older',
	}, { retry: 15 })) {
		const page = Object.values(data?.query?.pages || {})[0];
		for (const { revid, timestamp, content } of page?.revisions || []) {
			if (typeof content === 'string') {
				yield { revid, timestamp, content };
				if (++count >= maxRevisions || sinceMs !== undefined && Date.parse(timestamp) < sinceMs) {
					return;
				}
			}
		}
	}
}

export async function computePageAnchorState(
	api: MediaWikiApi,
	title: string,
	sinceIso: string,
): Promise<PageAnchorState> {
	const sinceMs = Date.parse(sinceIso);
	const revs = await Array.fromAsync(fetchPageRevisions(api, title, MAX_REVISIONS_SCAN, sinceMs));

	const chronological = [...revs].reverse();
	const firstInWindowIdx = chronological.findIndex((r) => Date.parse(r.timestamp) >= sinceMs);
	const relevant = firstInWindowIdx < 0 ? [] : chronological.slice(Math.max(0, firstInWindowIdx - 1));
	if (relevant.length < 2) {
		const finalAnchors = revs[0] ? extractAnchors(revs[0].content).all : new Set<string>();
		return { renameMap: new Map(), brokenAnchors: new Map(), finalAnchors };
	}

	const anchorSnapshots = relevant.map((r) => extractAnchors(r.content));
	const stepRenames: Array<Map<string, string>> = [];
	const removedCandidates = new Map<string, number | undefined>();
	for (let i = 1; i < anchorSnapshots.length; i++) {
		const { renames, removed } = detectSectionChanges(anchorSnapshots[i - 1], anchorSnapshots[i]);
		if (renames.size) {
			stepRenames.push(renames);
		}
		for (const item of removed) {
			removedCandidates.set(item, relevant[i].revid);
		}
	}

	const finalAnchors = anchorSnapshots[anchorSnapshots.length - 1].all;
	const renameMap = buildRenameMap(stepRenames, finalAnchors);
	const brokenAnchors = new Map<string, number | undefined>();
	for (const [anchor, revid] of removedCandidates) {
		if (!finalAnchors.has(anchor) && !renameMap.has(anchor)) {
			brokenAnchors.set(anchor, revid);
		}
	}
	return { renameMap, brokenAnchors, finalAnchors };
}

/**
 * Lazily walk older revisions of `title` to resolve historical section renames
 * for specific `missingAnchors` into `finalAnchors`.
 */
export async function resolveHistoricalRenames(
	api: MediaWikiApi,
	title: string,
	missingAnchors: Set<string> | undefined,
	finalAnchors: Set<string>,
	maxRevisions = MAX_REVISIONS_SCAN,
): Promise<Map<string, string>> {
	if (missingAnchors && !missingAnchors.size || !finalAnchors.size) {
		return new Map();
	}
	const stepRenames: Array<Map<string, string>> = [];
	let newer: ReturnType<typeof extractAnchors> | undefined;
	for await (const revision of fetchPageRevisions(api, title, maxRevisions)) {
		const older = extractAnchors(revision.content);
		if (newer) {
			const { renames } = detectSectionChanges(older, newer);
			if (renames.size) {
				stepRenames.push(renames);
			}
		}
		newer = older;
	}
	const fullMap = buildRenameMap(stepRenames.reverse(), finalAnchors);
	if (!missingAnchors) {
		return fullMap;
	}
	const resolved = new Map<string, string>();
	for (const anchor of missingAnchors) {
		const target = fullMap.get(anchor);
		if (target) {
			resolved.set(anchor, target);
		}
	}
	return resolved;
}

const HAS_HAN_RE = /\p{Script=Han}/u;
const IN_FLIGHT_CONVERSIONS = new WeakMap<Map<string, string>, Map<string, Promise<void>>>();
const WIKITEXT_ESCAPE_MAP: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'[': '&#91;',
	']': '&#93;',
	'{': '&#123;',
	'}': '&#125;',
	"'": '&#39;',
	'=': '&#61;',
	'*': '&#42;',
	'#': '&#35;',
	':': '&#58;',
	';': '&#59;',
	'|': '&#124;',
	'~': '&#126;',
	_: '&#95;',
};

function escapeWikitextText(text: string): string {
	return text.replace(/[&<>[\]{}'=*#:;|~_]/g, (ch) => WIKITEXT_ESCAPE_MAP[ch]);
}

function addUnambiguousKey(
	map: Map<string, string>,
	ambiguous: Set<string>,
	key: string,
	value: string,
): void {
	if (!key || ambiguous.has(key)) {
		return;
	}
	const existing = map.get(key);
	if (existing && existing !== value) {
		map.delete(key);
		ambiguous.add(key);
	} else {
		map.set(key, value);
	}
}

/**
 * Batch-convert uncached Han-containing anchors to `zh-hans` using MediaWiki `action=parse`.
 */
export async function convertAnchorsToZhHans(
	api: MediaWikiApi,
	anchors: Iterable<string>,
	cache: Map<string, string>,
): Promise<void> {
	let pending = IN_FLIGHT_CONVERSIONS.get(cache);
	if (!pending) {
		pending = new Map<string, Promise<void>>();
		IN_FLIGHT_CONVERSIONS.set(cache, pending);
	}

	const toFetch: string[] = [];
	const waitFor = new Set<Promise<void>>();
	const seen = new Set<string>();
	for (const raw of anchors) {
		if (!raw || cache.has(raw) || seen.has(raw)) {
			continue;
		}
		seen.add(raw);
		if (!HAS_HAN_RE.test(raw)) {
			cache.set(raw, raw);
			continue;
		}
		const existing = pending.get(raw);
		if (existing) {
			waitFor.add(existing);
			continue;
		}
		toFetch.push(raw);
	}

	let batchPromise: Promise<void> | undefined;
	if (toFetch.length) {
		batchPromise = (async () => {
			const CHUNK_SIZE = 100;
			for (let i = 0; i < toFetch.length; i += CHUNK_SIZE) {
				const chunk = toFetch.slice(i, i + CHUNK_SIZE);
				const wikitext = chunk.map((item, idx) => `<span id="wbv-${idx}">${escapeWikitextText(item)}</span>`).join('\n');
				const { data } = await api.post<{ parse?: { text?: string } }>({
					action: 'parse',
					text: wikitext,
					contentmodel: 'wikitext',
					prop: 'text',
					disablelimitreport: true,
					disableeditsection: true,
					disabletoc: true,
					variant: 'zh-hans',
				}, { retry: 15 });
				const html = data?.parse?.text;
				if (typeof html !== 'string') {
					continue;
				}
				const $ = load(html);
				for (let idx = 0; idx < chunk.length; idx++) {
					const el = $(`#wbv-${idx}`);
					const converted = el.text();
					if (el.length > 0 && converted) {
						cache.set(chunk[idx], converted);
					}
				}
			}
		})().finally(() => {
			for (const item of toFetch) {
				if (pending.get(item) === batchPromise) {
					pending.delete(item);
				}
			}
		});
		for (const item of toFetch) {
			pending.set(item, batchPromise);
		}
	}

	if (waitFor.size || batchPromise) {
		await Promise.all([...waitFor, ...batchPromise ? [batchPromise] : []]);
	}
}

/**
 * Resolve unresolved Han-script anchors against `finalAnchors` by normalizing both sides
 * to `zh-hans` in a single cached MediaWiki `action=parse` batch.
 */
export async function resolveVariantRenames(
	api: MediaWikiApi,
	missingAnchors: Set<string>,
	finalAnchors: Set<string>,
	cache: Map<string, string>,
): Promise<Map<string, string>> {
	const hanMissing = [...missingAnchors].filter((a) => HAS_HAN_RE.test(a));
	const hanFinal = [...finalAnchors].filter((a) => HAS_HAN_RE.test(a));
	if (!hanMissing.length || !hanFinal.length) {
		return new Map();
	}

	try {
		await convertAnchorsToZhHans(api, [...hanFinal, ...hanMissing], cache);
	} catch (err) {
		console.warn('Failed to convert anchors to zh-hans:', err instanceof Error ? err.message : String(err));
		return new Map();
	}

	const exactMap = new Map<string, string>();
	const exactAmbiguous = new Set<string>();
	const reducedMap = new Map<string, string>();
	const reducedAmbiguous = new Set<string>();
	for (const anchor of hanFinal) {
		const converted = cache.get(anchor) ?? anchor;
		addUnambiguousKey(exactMap, exactAmbiguous, normalizeAnchor(converted), anchor);
		const reduced = reduceSectionTitle(converted);
		if (reduced.length >= 2) {
			addUnambiguousKey(reducedMap, reducedAmbiguous, reduced, anchor);
		}
	}

	const resolved = new Map<string, string>();
	for (const missing of hanMissing) {
		const converted = cache.get(missing) ?? missing;
		const match = exactMap.get(normalizeAnchor(converted))
			?? reducedMap.get(reduceSectionTitle(converted));
		if (match && match !== missing) {
			resolved.set(missing, match);
		}
	}
	return resolved;
}

export async function saveTalkPage(
	api: MediaWikiApi,
	talkTitle: string,
	talkResult: { content: string; addedCount: number; removedCount: number; templateRemoved: boolean },
	baseRevisionId?: number,
): Promise<void> {
	const summary = talkResult.templateRemoved
		? '失效锚点已全部修复，移除{{Broken anchors}}提醒'
		: `更新{{Broken anchors}}提醒（新增${talkResult.addedCount}处，移除${talkResult.removedCount}处）`;

	const { data } = await api.postWithToken('csrf', {
		action: 'edit',
		title: talkTitle,
		text: talkResult.content,
		summary,
		bot: true,
		minor: true,
		tags: 'Bot',
		watchlist: 'nochange',
		// A blank edit can be guarded by revision ID even when the notice was the only content.
		...baseRevisionId === undefined ? { createonly: true } : { baserevid: baseRevisionId, nocreate: true },
	}, { retry: 25, noCache: true });
	assertEditSuccess(data);
	console.log(JSON.stringify(data));
}
