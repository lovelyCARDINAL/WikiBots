import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { saveOrDeleteTalkPage } from '#lib/wiki/deletePage.ts';
import { buildRenameMap, detectSectionChanges, extractAnchors, type ExtractAnchorsOptions } from './index.ts';

const SKIP_EDIT_NAMESPACES = new Set([8, 828]);

export function isAnchorScanAllowed(title: string, skipNamespaces?: ReadonlySet<number>): boolean {
	return !skipNamespaces?.has(Parser.normalizeTitle(title).ns);
}

export function isEditableAnchorPage(title: string, skipNamespaces?: ReadonlySet<number>): boolean {
	const { ns } = Parser.normalizeTitle(title);
	return !SKIP_EDIT_NAMESPACES.has(ns) && !skipNamespaces?.has(ns);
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
	return title.getTitle();
}

/**
 * Collect titles used in links and the redirect pages with a section target.
 */
export async function getTargetLinks(
	api: MediaWikiApi,
	title: string,
	skipNamespaces?: ReadonlySet<number>,
): Promise<{ titles: Set<string>; sectionRedirects: Set<string> }> {
	const titles = new Set([Parser.normalizeTitle(title).getTitle()]);
	const sectionRedirects = new Set<string>();
	for await (const data of paginate<{
		query?: { pages?: Record<string, { redirects?: Array<{ title: string; fragment?: string }> }> };
	}>(api, {
		prop: 'redirects',
		titles: title,
		rdprop: 'title|fragment',
		rdlimit: 'max',
	}, { retry: 10 })) {
		for (const page of Object.values(data?.query?.pages || {})) {
			for (const rd of page.redirects || []) {
				if (rd.title && isAnchorScanAllowed(rd.title, skipNamespaces)) {
					const normalized = Parser.normalizeTitle(rd.title).getTitle();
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
	skipNamespaces?: ReadonlySet<number>,
): Promise<{ content?: string; revid?: number } | undefined> {
	const { data } = await api.post<{
		query?: { pages?: Record<string, { ns?: number; revisions?: Array<{ content?: string; revid?: number }> }> };
	}>({
		prop: 'revisions',
		titles: title,
		rvprop: 'ids|content',
		...redirects && { redirects: true },
	}, { retry: 15 });
	const page = Object.values(data?.query?.pages || {})[0];
	return page && (page.ns === undefined || !skipNamespaces?.has(page.ns)) ? page.revisions?.[0] : undefined;
}

export async function fetchPageContent(
	api: MediaWikiApi, title: string, redirects = false, skipNamespaces?: ReadonlySet<number>,
): Promise<string | undefined> {
	return (await fetchPageRevision(api, title, redirects, skipNamespaces))?.content;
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
					backlinks.add(Parser.normalizeTitle(item.title).getTitle());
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
	renameMap: Map<string, string | null>;
	brokenAnchors: Map<string, number | undefined>;
	finalAnchors: Set<string>;
	historyTruncated: boolean;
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
	onTruncated?: () => void,
	canContinue?: () => boolean,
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
		const revisions = page?.revisions ?? [];
		for (const [index, { revid, timestamp, content }] of revisions.entries()) {
			if (typeof content !== 'string') {
				continue;
			}
			yield { revid, timestamp, content };
			if (sinceMs !== undefined && Date.parse(timestamp) < sinceMs) {
				return;
			}
			if (++count >= maxRevisions) {
				if (index + 1 < revisions.length || data.continue?.rvcontinue) {
					onTruncated?.();
				}
				return;
			}
		}
		if (data.continue && canContinue && !canContinue()) {
			onTruncated?.();
			return;
		}
	}
}

export async function computePageAnchorState(
	api: MediaWikiApi,
	title: string,
	sinceIso: string,
	anchorOptions?: ExtractAnchorsOptions,
	canContinue?: () => boolean,
): Promise<PageAnchorState> {
	const sinceMs = Date.parse(sinceIso);
	let historyTruncated = false;
	// A checkpointed scan must reach its baseline, even on a heavily edited page.
	// Keep parsed anchors rather than retaining unbounded page text as we paginate.
	const snapshots = await Array.fromAsync(fetchPageRevisions(
		api, title, canContinue ? Infinity : MAX_REVISIONS_SCAN, sinceMs, () => {
			historyTruncated = true;
		}, canContinue,
	), ({ revid, timestamp, content }) => ({ revid, timestamp, anchors: extractAnchors(content, anchorOptions) }));

	const finalAnchors = snapshots[0]?.anchors.all ?? new Set<string>();
	const chronological = snapshots.reverse();
	const firstInWindowIdx = chronological.findIndex((r) => Date.parse(r.timestamp) >= sinceMs);
	const relevant = firstInWindowIdx < 0 ? [] : chronological.slice(Math.max(0, firstInWindowIdx - 1));
	const stepRenames: Array<Map<string, string | null>> = [];
	const removedCandidates = new Map<string, number | undefined>();
	for (let i = 1; i < relevant.length; i++) {
		const { renames, removed } = detectSectionChanges(relevant[i - 1].anchors, relevant[i].anchors);
		if (renames.size) {
			stepRenames.push(renames);
		}
		for (const item of removed) {
			removedCandidates.set(item, relevant[i].revid);
		}
	}

	const renameMap = buildRenameMap(stepRenames, finalAnchors);
	const brokenAnchors = new Map<string, number | undefined>();
	for (const [anchor, revid] of removedCandidates) {
		if (!finalAnchors.has(anchor) && (!renameMap.has(anchor) || renameMap.get(anchor) === null)) {
			brokenAnchors.set(anchor, revid);
		}
	}
	for (const [anchor, replacement] of renameMap) {
		if (replacement === null && !brokenAnchors.has(anchor)) {
			brokenAnchors.set(anchor, undefined);
		}
	}
	return { renameMap, brokenAnchors, finalAnchors, historyTruncated };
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
	anchorOptions?: ExtractAnchorsOptions,
): Promise<Map<string, string | null>> {
	if (missingAnchors && !missingAnchors.size || !finalAnchors.size) {
		return new Map();
	}
	const stepRenames: Array<Map<string, string | null>> = [];
	let newer: ReturnType<typeof extractAnchors> | undefined;
	for await (const revision of fetchPageRevisions(api, title, maxRevisions)) {
		const older = extractAnchors(revision.content, anchorOptions);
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
	const resolved = new Map<string, string | null>();
	for (const anchor of missingAnchors) {
		const target = fullMap.get(anchor);
		if (target !== undefined) {
			resolved.set(anchor, target);
		}
	}
	return resolved;
}

export interface SaveTalkPageOptions {
	signal?: AbortSignal;
	tags?: string;
	formatSummary?: (summary: string) => string;
	formatDeleteReason?: (reason: string) => string;
}

export interface AnchorTaskOptions extends SaveTalkPageOptions {
	anchorOptions?: ExtractAnchorsOptions;
	sectionLinkTemplates?: RegExp;
	skipNamespaces?: ReadonlySet<number>;
	deniesEdit: (content: string, notification?: boolean) => boolean;
}

export async function saveTalkPage(
	api: MediaWikiApi,
	talkTitle: string,
	talkResult: { content: string; addedCount: number; removedCount: number; templateRemoved: boolean },
	baseRevisionId?: number,
	{ tags, formatSummary, formatDeleteReason = formatSummary, signal }: SaveTalkPageOptions = {},
): Promise<void> {
	const rawSummary = talkResult.templateRemoved
		? '失效锚点已全部修复，移除{{Broken anchors}}提醒'
		: `更新{{Broken anchors}}提醒（新增${talkResult.addedCount}处，移除${talkResult.removedCount}处）`;
	const rawDeleteReason = '失效锚点已全部修复，移除{{Broken anchors}}并删除空白讨论页';

	await saveOrDeleteTalkPage(api, {
		title: talkTitle,
		content: talkResult.content,
		baseRevisionId,
		allowDelete: talkResult.templateRemoved,
		summary: formatSummary ? formatSummary(rawSummary) : rawSummary,
		deleteReason: formatDeleteReason?.(rawDeleteReason) ?? rawDeleteReason,
		tags,
		signal,
	});
}
