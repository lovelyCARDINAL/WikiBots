import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '../core/paginate.ts';
import { assertEditSuccess } from '../core/retry.ts';
import { buildRenameMap, detectSectionChanges, extractAnchors } from './index.ts';

/**
 * Fetch normalized title set (page itself + redirects pointing to it).
 */
export async function getTargetTitleSet(api: MediaWikiApi, title: string): Promise<Set<string>> {
	const titles = new Set([Parser.normalizeTitle(title).title]);
	for await (const data of paginate(api, {
		prop: 'redirects',
		titles: title,
		rdlimit: 'max',
	})) {
		const pages = Object.values((data?.query?.pages || {}) as Record<string, { redirects?: Array<{ title?: string }> }>);
		for (const page of pages) {
			for (const rd of page.redirects || []) {
				if (rd.title) {
					titles.add(Parser.normalizeTitle(rd.title).title);
				}
			}
		}
	}
	return titles;
}

export async function fetchPageContent(api: MediaWikiApi, title: string, redirects = false): Promise<string | undefined> {
	const { data } = await api.post<{
		query?: { pages?: Record<string, { revisions?: Array<{ content?: string }> }> };
	}>({
		prop: 'revisions',
		titles: title,
		rvprop: 'content',
		...redirects && { redirects: true },
	}, { retry: 15 });
	return Object.values(data?.query?.pages || {})[0]?.revisions?.[0]?.content;
}

export interface GetBacklinksResult {
	titles: string[];
	exceededLimit: boolean;
}

export async function getBacklinks(
	api: MediaWikiApi,
	targetTitles: Set<string>,
	options?: { namespaces?: string; maxBacklinks?: number },
): Promise<GetBacklinksResult> {
	const backlinks = new Set<string>();
	const { namespaces, maxBacklinks } = options ?? {};
	for (const targetTitle of targetTitles) {
		for await (const data of paginate(api, {
			list: 'backlinks',
			bltitle: targetTitle,
			...namespaces !== undefined && { blnamespace: namespaces },
			blfilterredir: 'nonredirects',
			bllimit: 'max',
		})) {
			for (const item of data?.query?.backlinks || []) {
				if (item.title) {
					backlinks.add(item.title);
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

async function fetchPageRevisions(
	api: MediaWikiApi,
	title: string,
	maxRevisions: number,
	sinceMs?: number,
): Promise<RevisionItem[]> {
	const revs: RevisionItem[] = [];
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
		const batch = (page?.revisions || []).filter(
			(r): r is RevisionItem => typeof r.content === 'string',
		);
		if (!batch.length) {
			break;
		}
		let stop = false;
		for (const rev of batch) {
			revs.push(rev);
			if (sinceMs !== undefined && Date.parse(rev.timestamp) < sinceMs || revs.length >= maxRevisions) {
				stop = true;
				break;
			}
		}
		if (stop) {
			break;
		}
	}
	return revs;
}

export async function computePageAnchorState(
	api: MediaWikiApi,
	title: string,
	sinceIso: string,
): Promise<PageAnchorState> {
	const sinceMs = Date.parse(sinceIso);
	const revs = await fetchPageRevisions(api, title, MAX_REVISIONS_SCAN, sinceMs);

	if (revs.length < 2) {
		return { renameMap: new Map(), brokenAnchors: new Map(), finalAnchors: new Set() };
	}

	const chronological = [...revs].reverse();
	const firstInWindowIdx = chronological.findIndex((r) => Date.parse(r.timestamp) >= sinceMs);
	const startIdx = firstInWindowIdx > 0 ? firstInWindowIdx - 1 : 0;
	const relevant = chronological.slice(startIdx);
	if (relevant.length < 2) {
		return { renameMap: new Map(), brokenAnchors: new Map(), finalAnchors: new Set() };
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
	const revs = await fetchPageRevisions(api, title, maxRevisions);
	if (revs.length < 2) {
		return new Map();
	}

	const chronological = [...revs].reverse();
	const anchorSnapshots = chronological.map((r) => extractAnchors(r.content));
	const stepRenames: Array<Map<string, string>> = [];
	for (let i = 1; i < anchorSnapshots.length; i++) {
		const { renames } = detectSectionChanges(anchorSnapshots[i - 1], anchorSnapshots[i]);
		if (renames.size) {
			stepRenames.push(renames);
		}
	}
	const fullMap = buildRenameMap(stepRenames, finalAnchors);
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

export async function saveOrDeleteTalkPage(
	api: MediaWikiApi,
	talkTitle: string,
	talkResult: { content: string; addedCount: number; removedCount: number; templateRemoved: boolean },
	nocreate = false,
): Promise<void> {
	if (talkResult.templateRemoved && !talkResult.content.trim()) {
		await api.postWithToken('csrf', {
			action: 'delete',
			title: talkTitle,
			reason: '失效锚点已全部修复，移除{{Broken anchors}}后讨论页为空',
			tags: 'Bot',
			watchlist: 'nochange',
		}, { retry: 25, noCache: true }).then(({ data: delRes }) => console.log(JSON.stringify(delRes)));
		return;
	}

	const summary = talkResult.templateRemoved
		? '失效锚点已全部修复，移除{{Broken anchors}}提醒'
		: `更新{{Broken anchors}}提醒（新增${talkResult.addedCount}处，移除${talkResult.removedCount}处）`;

	const editParams: MwApiParams = {
		action: 'edit',
		title: talkTitle,
		text: talkResult.content,
		summary,
		bot: true,
		minor: true,
		tags: 'Bot',
		watchlist: 'nochange',
	};
	if (nocreate) {
		editParams.nocreate = true;
	}

	const { data } = await api.postWithToken('csrf', editParams, { retry: 25, noCache: true });
	assertEditSuccess(data);
	console.log(JSON.stringify(data));
}
