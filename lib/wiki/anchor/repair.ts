import { appendFile } from 'node:fs/promises';
import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { editTimeData, getTimeData, type CheckpointSite } from '#lib/runtime/lastTime.ts';
import logger, { c } from '#lib/runtime/logger.ts';
import { warnWriteDependency } from '#lib/runtime/wikiWriteSummary.ts';
import type { WikiToken } from '#lib/wiki/parserTypes.ts';
import { buildArchiveMap, type ArchiveMatches, type ArchiveRootResolver } from './archive.ts';
import {
	buildFuzzyAnchorMap,
	extractAnchors,
	findBrokenAnchorLinks,
	normalizeAnchor,
	parseBrokenAnchorLine,
	reduceSectionTitle,
	rewriteAnchorLinks,
	scanSectionLinks,
	updateBrokenAnchorsTalkPage,
	type FixAnchorConfig,
} from './index.ts';
import { createAnchorPageRun, type AnchorPageRun } from './pageRun.ts';
import { createVariantRenameResolver, type ResolveVariantRenames } from './variant.ts';
import {
	computePageAnchorState,
	fetchPageContent,
	fetchPageRevision,
	getBacklinks,
	getTargetLinks,
	isAnchorScanAllowed,
	isEditableAnchorPage,
	resolveHistoricalRenames,
	saveTalkPage,
	type AnchorTaskOptions,
	type PageAnchorState,
} from './wiki.ts';
import { finishIncompleteAnchorScan, oldestRecentChange, runAnchorWindows, windowTargets } from './windows.ts';

const TIME_KEY = 'fix-anchor';
const MAX_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BACKLINKS = 2000;

function historyLimitMessage(title: string, sinceIso: string): string {
	return `[[${title}]]：修订历史达到读取上限，未能覆盖 ${sinceIso} 起的扫描窗口。`;
}

interface AnchorRepairOptions extends AnchorTaskOptions {
	checkpointSite?: CheckpointSite;
	maxBacklinks?: number;
	removeNoticeTemplate?: string;
	skipLinkSourceNamespaces?: ReadonlySet<number>;
	getAdditionalArchiveRoot?: ArchiveRootResolver;
}

function pageHasLinkTo(
	content: string | WikiToken, targetTitle: string, targetAnchor: string, pageTitle: string, sectionLinkTemplates?: RegExp,
): boolean {
	const normTarget = Parser.normalizeTitle(targetTitle).getTitle();
	const normAnchor = normalizeAnchor(targetAnchor);
	for (const { title, anchor } of scanSectionLinks(content, pageTitle, sectionLinkTemplates)) {
		if (title === normTarget && anchor === normAnchor) {
			return true;
		}
	}
	return false;
}

function collectUnresolvedAnchors(
	content: WikiToken,
	normalizedTargetTitles: Set<string>,
	finalAnchors: Set<string>,
	renameMap: ReadonlyMap<string, string | null>,
	pageTitle: string,
	sectionLinkTemplates?: RegExp,
	checkArchives = false,
): Set<string> {
	const unresolved = new Set<string>();
	if (!finalAnchors.size && !checkArchives) {
		return unresolved;
	}
	for (const { title, anchor } of scanSectionLinks(content, pageTitle, sectionLinkTemplates)) {
		if (normalizedTargetTitles.has(title) && anchor && !finalAnchors.has(anchor) && !renameMap.has(anchor)) {
			unresolved.add(anchor);
		}
	}
	return unresolved;
}

interface ProcessCandidateOptions {
	api: MediaWikiApi;
	pageTitle: string;
	targetTitle: string;
	normalizedTarget: string;
	targetTitles: Set<string>;
	state: PageAnchorState;
	fuzzyMap: Map<string, string>;
	resolveVariantRenames: ResolveVariantRenames;
	getHistoricalRenames: () => Promise<Map<string, string | null>>;
	getArchiveMatches?: () => Promise<ArchiveMatches | undefined>;
	options: AnchorRepairOptions;
}

async function resolveCandidateAnchors(
	originalRoot: WikiToken,
	{
		pageTitle,
		targetTitles,
		state: { renameMap, finalAnchors, historyTruncated },
		fuzzyMap,
		resolveVariantRenames,
		getHistoricalRenames,
		getArchiveMatches,
		options: { sectionLinkTemplates },
	}: ProcessCandidateOptions,
) {
	// An incomplete window still proves the explicit renames it contains. Do not
	// infer additional renames from older history, variants or fuzzy matches.
	const unresolved = historyTruncated ? new Set<string>()
		: collectUnresolvedAnchors(originalRoot, targetTitles, finalAnchors, renameMap, pageTitle, sectionLinkTemplates, !!getArchiveMatches);
	const resolved = new Map<string, string | { title: string; anchor: string } | null>(renameMap);
	const historicalAmbiguity = new Set<string>();
	const historicalRenames = unresolved.size && finalAnchors.size ? await getHistoricalRenames() : new Map<string, string | null>();
	for (const anchor of unresolved) {
		if (historicalRenames.get(anchor) === null) {
			historicalAmbiguity.add(anchor);
			resolved.set(anchor, null);
			unresolved.delete(anchor);
		}
	}
	if (getArchiveMatches && unresolved.size) {
		const archives = await getArchiveMatches();
		for (const anchor of unresolved) {
			const match = archives?.unique.get(anchor);
			if (match || !archives || archives.ambiguous.has(anchor)) {
				// An ambiguous or incomplete archive lookup must not fall through to a guess.
				resolved.set(anchor, match ?? null);
				unresolved.delete(anchor);
			}
		}
	}
	if (unresolved.size && finalAnchors.size) {
		for (const anchor of unresolved) {
			const replacement = historicalRenames.get(anchor);
			if (replacement) {
				resolved.set(anchor, replacement);
			}
		}
		const stillUnresolved = new Set(
			[...unresolved].filter((anchor) => !resolved.has(anchor) && !fuzzyMap.has(reduceSectionTitle(anchor))),
		);
		if (stillUnresolved.size) {
			const variantRenames = await resolveVariantRenames(stillUnresolved, finalAnchors);
			for (const [anchor, replacement] of variantRenames) {
				resolved.set(anchor, replacement);
			}
		}
	}
	return { resolved, historicalAmbiguity };
}

async function rewriteCandidatePage(input: ProcessCandidateOptions, signal: AbortSignal): Promise<{ changed: boolean; latestContent: string; unchangedRoot?: WikiToken; historicalAmbiguity: Set<string> } | undefined> {
	const { api, pageTitle, targetTitle, normalizedTarget, targetTitles, state: { finalAnchors, historyTruncated }, options } = input;
	const { sectionLinkTemplates, deniesEdit, formatSummary, tags } = options;
	const revision = await fetchPageRevision(api, pageTitle);
	const content = revision?.content;
	if (!revision?.revid || !content || deniesEdit(content)) {
		return undefined;
	}

	const originalRoot = Parser.parse(content);
	const isSelf = Parser.normalizeTitle(pageTitle).getTitle() === normalizedTarget;
	const { resolved, historicalAmbiguity } = await resolveCandidateAnchors(originalRoot, input);

	const { changed, content: latestContent, replacements } = rewriteAnchorLinks(
		content, targetTitles, resolved, isSelf, historyTruncated ? undefined : finalAnchors, sectionLinkTemplates && {
			templateNames: sectionLinkTemplates,
			onMixedArchiveTargets: (template) => logger.warn(`[[${pageTitle}]]：章节链接指向多个页面，跳过 ${template}`),
		}, originalRoot,
	);
	if (changed) {
		const summary = `修复指向[[${targetTitle}]]的失效章节锚点（${replacements.length}处）`;
		signal.throwIfAborted();
		const { data } = await api.postWithToken('csrf', {
			action: 'edit',
			title: pageTitle,
			text: latestContent,
			baserevid: revision.revid,
			summary: formatSummary ? formatSummary(summary) : summary,
			bot: true,
			minor: true,
			nocreate: true,
			...tags && { tags },
			watchlist: 'nochange',
		}, { retry: 25, signal });
		assertEditSuccess(data);
		console.log(JSON.stringify(data));
	}

	return { changed, latestContent, unchangedRoot: changed ? undefined : originalRoot, historicalAmbiguity };
}

async function processCandidatePage(
	input: ProcessCandidateOptions,
	pageRun: AnchorPageRun,
	refreshTarget: () => Promise<TargetSnapshot | undefined>,
): Promise<void> {
	const { api, pageTitle, normalizedTarget, options } = input;
	const { sectionLinkTemplates, deniesEdit, removeNoticeTemplate } = options;
	const result = await pageRun.attempt(pageTitle, async (retry) => {
		const refreshed = retry ? await refreshTarget() : input;
		if (!refreshed) {
			return;
		}
		const current = retry ? { ...input, ...refreshed } : input;
		const rewritten = await rewriteCandidatePage(current, pageRun.signal);
		return rewritten && { rewritten, current };
	});
	if (!result) {
		return;
	}
	const { rewritten, current } = result;
	const parsedPageTitle = Parser.normalizeTitle(pageTitle);
	if (parsedPageTitle.isTalkPage()) {
		return;
	}
	const talkTitle = parsedPageTitle.toTalkPage().getTitle();
	if (!isEditableAnchorPage(talkTitle, options.skipNamespaces)) {
		return;
	}
	await pageRun.attempt(talkTitle, async (retry) => {
		const latestContent = retry ? await fetchPageContent(api, pageTitle) : rewritten.latestContent;
		if (!latestContent || retry && deniesEdit(latestContent)) {
			return;
		}
		const refreshed = retry ? await refreshTarget() : current;
		if (!refreshed) {
			return;
		}
		const { targetTitles, state: { brokenAnchors, finalAnchors } } = refreshed;
		const isSelf = parsedPageTitle.getTitle() === normalizedTarget;
		// Reparse fresh revisions and serialized rewrites; the mutated tree can have
		// different structure than the saved wikitext would parse to.
		const latestRoot = (retry ? undefined : rewritten.unchangedRoot) ?? Parser.parse(latestContent);
		const noticeAnchors = new Map(brokenAnchors);
		for (const anchor of rewritten.historicalAmbiguity) {
			if (!finalAnchors.has(anchor) && !noticeAnchors.has(anchor)) {
				noticeAnchors.set(anchor, undefined);
			}
		}
		const remainingBroken = findBrokenAnchorLinks(latestRoot, targetTitles, noticeAnchors, isSelf, sectionLinkTemplates);
		if (!remainingBroken.length && !rewritten.changed) {
			return;
		}

		const talkRevision = await fetchPageRevision(api, talkTitle);
		if (talkRevision && (!talkRevision.revid || typeof talkRevision.content !== 'string')) {
			return;
		}
		const talkContent = talkRevision?.content ?? '';
		if (!talkContent && !remainingBroken.length || deniesEdit(talkContent, remainingBroken.length > 0)) {
			return;
		}

		const talkResult = updateBrokenAnchorsTalkPage(talkContent, {
			addLinks: remainingBroken,
			removeTemplate: removeNoticeTemplate,
			subjectTitle: pageTitle,
			isStillBroken: (linkTitle, linkAnchor) => !targetTitles.has(linkTitle)
				|| !finalAnchors.has(linkAnchor) && pageHasLinkTo(latestRoot, linkTitle, linkAnchor, pageTitle, sectionLinkTemplates),
		});
		if (talkResult.changed) {
			await saveTalkPage(api, talkTitle, talkResult, talkRevision?.revid, { ...options, signal: pageRun.signal });
		}
	});
}

type TargetSnapshot = Pick<ProcessCandidateOptions, 'state' | 'targetTitles' | 'fuzzyMap' | 'getHistoricalRenames' | 'getArchiveMatches'>;

function targetSnapshot(
	api: MediaWikiApi,
	targetTitle: string,
	state: PageAnchorState,
	targetTitles: Set<string>,
	options: AnchorRepairOptions,
	force: boolean,
	lookupArchives?: (anchors: ReadonlySet<string>) => Promise<ArchiveMatches | undefined>,
): TargetSnapshot {
	let historicalPromise: Promise<Map<string, string | null>> | undefined;
	let archivesPromise: Promise<ArchiveMatches | undefined> | undefined;
	return {
		state,
		targetTitles,
		fuzzyMap: buildFuzzyAnchorMap(state.finalAnchors),
		getArchiveMatches: lookupArchives && (() => archivesPromise ??= lookupArchives(state.finalAnchors)),
		getHistoricalRenames: () => historicalPromise ??= resolveHistoricalRenames(
			api, targetTitle, undefined, state.finalAnchors, force ? Infinity : undefined, options.anchorOptions,
		),
	};
}

async function processTargetPage(
	api: MediaWikiApi,
	targetTitle: string,
	state: PageAnchorState,
	ignoredPages: Set<string>,
	resolveVariantRenames: ResolveVariantRenames,
	options: AnchorRepairOptions,
	pageRun: AnchorPageRun,
	sinceIso: string,
	force = false,
	canStart?: () => boolean,
	configuredSubpages = new Set<string>(),
): Promise<void> {
	const normalizedTarget = Parser.normalizeTitle(targetTitle).getTitle();
	const extraRoot = options.getAdditionalArchiveRoot?.(normalizedTarget);
	const extraPrefix = extraRoot && `${Parser.normalizeTitle(extraRoot.title).getTitle()}/`;
	const lookupArchives = extraRoot && ((anchors: ReadonlySet<string>) => buildArchiveMap(api, normalizedTarget, configuredSubpages, ignoredPages, pageRun, options, anchors));
	const { titles: targetTitles, sectionRedirects } = await getTargetLinks(api, targetTitle, options.skipNamespaces);
	const includeTitle = (title: string): boolean => {
		const parsed = Parser.normalizeTitle(title);
		return isEditableAnchorPage(title, options.skipNamespaces)
			&& !options.skipLinkSourceNamespaces?.has(parsed.ns)
			&& !ignoredPages.has(parsed.getTitle())
			&& (!extraPrefix || !parsed.getTitle().startsWith(extraPrefix));
	};
	const maxBacklinks = options.maxBacklinks ?? DEFAULT_MAX_BACKLINKS;
	const { titles: backlinks, exceededLimit } = await getBacklinks(api, targetTitles, {
		maxBacklinks: force ? undefined : maxBacklinks,
		includeTitle,
	});
	if (exceededLimit) {
		logger.warn(`${c.page(targetTitle)} has more than ${c.num(maxBacklinks)} backlinks. Run with this target page to check them explicitly.`);
	} else if (!force && backlinks.length > DEFAULT_MAX_BACKLINKS) {
		logger.info(`${c.page(targetTitle)} has ${c.num(backlinks.length)} backlinks to scan (trial limit: ${c.num(maxBacklinks)}).`);
	}
	const candidates = new Set([normalizedTarget, ...sectionRedirects, ...backlinks]);
	const snapshot = targetSnapshot(api, targetTitle, state, targetTitles, options, force, lookupArchives);
	let warnedAboutHistoryLimit = state.historyTruncated;
	const refreshTarget = async () => {
		if (canStart && !canStart()) {
			return;
		}
		const [freshState, links] = await Promise.all([
			computePageAnchorState(api, targetTitle, sinceIso, options.anchorOptions, canStart),
			getTargetLinks(api, targetTitle, options.skipNamespaces),
		]);
		if (freshState.historyTruncated) {
			if (canStart) {
				logger.warn(`${c.page(targetTitle)}：运行时间到，冲突重试未读完整修订历史；本段不存档。`);
				return;
			}
			if (!warnedAboutHistoryLimit) {
				warnedAboutHistoryLimit = true;
				logger.warn(`${historyLimitMessage(targetTitle, sinceIso)}仅处理已确认的变更。`);
			}
		}
		return targetSnapshot(api, targetTitle, freshState, links.titles, options, force, lookupArchives);
	};

	await mapLimit([...candidates].filter(includeTitle), 5, (pageTitle) => {
		if (canStart && !canStart()) {
			return;
		}
		return processCandidatePage({
			...snapshot,
			api,
			pageTitle,
			targetTitle,
			normalizedTarget,
			resolveVariantRenames,
			options,
		}, pageRun, refreshTarget);
	});
}

async function sweepTalkPage(
	api: MediaWikiApi,
	talkTitle: string,
	anchorCache: Map<string, Set<string>>,
	getTargetAnchors: (targetTitle: string) => Promise<Set<string>>,
	options: AnchorRepairOptions,
	signal: AbortSignal,
): Promise<void> {
	const subjectTitle = Parser.normalizeTitle(talkTitle).toSubjectPage().getTitle();
	const [talkRevision, subjectContent] = await Promise.all([
		fetchPageRevision(api, talkTitle),
		fetchPageContent(api, subjectTitle),
	]);
	const talkContent = talkRevision?.content;
	if (!talkRevision?.revid || !talkContent || !subjectContent || options.deniesEdit(talkContent)) {
		return;
	}

	const tpl = Parser.parse(talkContent).querySelectorAll('template').find((t) => /^Template:Broken[ _]anchors$/i.test(t.name));
	if (!tpl) {
		return;
	}

	const targetTitlesToFetch = new Set<string>();
	for (const line of (tpl.getValue('links') || '').split(/\r?\n/)) {
		const parsed = parseBrokenAnchorLine(line, subjectTitle);
		if (parsed && isAnchorScanAllowed(parsed.title, options.skipNamespaces)) {
			targetTitlesToFetch.add(parsed.title);
		}
	}
	for (const t of targetTitlesToFetch) {
		await getTargetAnchors(t);
	}

	const talkResult = updateBrokenAnchorsTalkPage(talkContent, {
		addLinks: [],
		subjectTitle,
		isStillBroken: (linkTitle, linkAnchor) => pageHasLinkTo(subjectContent, linkTitle, linkAnchor, subjectTitle, options.sectionLinkTemplates)
			&& !anchorCache.get(linkTitle)?.has(linkAnchor),
	});
	if (talkResult.changed) {
		await saveTalkPage(api, talkTitle, talkResult, talkRevision.revid, { ...options, signal });
	}
}

async function collectBrokenAnchorTalkPages(
	api: MediaWikiApi,
	options: AnchorRepairOptions,
	canStart: () => boolean,
): Promise<string[] | false> {
	const talkPages: string[] = [];
	if (!canStart()) {
		return false;
	}
	for await (const data of paginate(api, { list: 'embeddedin', eititle: 'Template:Broken anchors', eilimit: 'max' })) {
		for (const item of data?.query?.embeddedin || []) {
			if (!item.title) {
				continue;
			}
			const parsed = Parser.normalizeTitle(item.title);
			if (parsed.isTalkPage()
				&& isAnchorScanAllowed(item.title, options.skipNamespaces)
				&& isAnchorScanAllowed(parsed.toSubjectPage().getTitle(), options.skipNamespaces)) {
				talkPages.push(item.title);
			}
		}
		if (data.continue && !canStart()) {
			return false;
		}
	}
	return talkPages;
}

async function cleanupResolvedBrokenAnchors(
	api: MediaWikiApi,
	options: AnchorRepairOptions,
	pageRun: AnchorPageRun,
	canStart: () => boolean = () => true,
): Promise<boolean> {
	const talkPages = await collectBrokenAnchorTalkPages(api, options, canStart);
	if (!talkPages) {
		return false;
	}
	if (!talkPages.length) {
		return true;
	}

	const anchorCache = new Map<string, Set<string>>();
	const makeLookup = (cache: Map<string, Set<string>>) => async (targetTitle: string): Promise<Set<string>> => {
		const norm = Parser.normalizeTitle(targetTitle).getTitle();
		if (cache.has(norm)) {
			return cache.get(norm)!;
		}
		const content = await fetchPageContent(api, norm, true, options.skipNamespaces);
		const anchors = content ? extractAnchors(content, options.anchorOptions).all : new Set<string>();
		cache.set(norm, anchors);
		return anchors;
	};

	let complete = true;
	await mapLimit(talkPages, 3, (talkTitle) => pageRun.attempt(talkTitle, (retry) => {
		if (!canStart()) {
			complete = false;
			return Promise.resolve();
		}
		const cache = retry ? new Map<string, Set<string>>() : anchorCache;
		return sweepTalkPage(api, talkTitle, cache, makeLookup(cache), options, pageRun.signal);
	}));
	return complete;
}

function logAnchorChanges(pageTitle: string, state: PageAnchorState): void {
	logger.info(`Detected anchor changes on ${c.page(pageTitle)}:`, {
		renames: Object.fromEntries(state.renameMap),
		removed: Object.fromEntries(state.brokenAnchors),
	});
}

async function repairAnchorWindows(
	api: MediaWikiApi,
	{ options, pageRun, ignoredPages, resolveVariantRenames, configuredSubpages }: {
		options: AnchorRepairOptions;
		pageRun: AnchorPageRun;
		ignoredPages: Set<string>;
		resolveVariantRenames: ResolveVariantRenames;
		configuredSubpages: Set<string>;
	},
	site: CheckpointSite,
	from: number,
	to: number,
): Promise<void> {
	const oldest = from < to ? await oldestRecentChange(api) : undefined;
	if (from < to && oldest === undefined) {
		throw new Error('No visible recent changes; cannot establish the anchor scan range');
	}
	if (oldest !== undefined && from < oldest) {
		warnWriteDependency('锚点历史区间', `站内最近更改最早可见记录为 ${new Date(oldest).toISOString()}，`
			+ `${new Date(from).toISOString()} 至该记录之间无法核实；从最早可见记录继续。`);
	}
	const { caughtUp, canStartWork, shouldContinue } = await runAnchorWindows({
		start: Math.max(from, Math.min(oldest ?? from, to)),
		end: to,
		finalSegment: process.env.ANCHOR_FIX_FINAL_SEGMENT === 'true',
		save: (checkpoint) => editTimeData(TIME_KEY, new Date(checkpoint).toISOString(), site),
		scan: async (since, until, canStart) => {
			const sinceIso = new Date(since).toISOString();
			const range = `[${sinceIso}, ${new Date(until).toISOString()})`;
			let interrupted = false;
			const withinBudget = (): boolean => {
				if (!canStart()) {
					interrupted = true;
				}
				return !interrupted;
			};
			try {
				const targets = await windowTargets(api, since, until, (title) => {
					const normalized = Parser.normalizeTitle(title).getTitle();
					return isAnchorScanAllowed(title, options.skipNamespaces) && !ignoredPages.has(normalized)
						? normalized : undefined;
				}, withinBudget);
				if (targets) {
					logger.step(`Checking ${c.num(targets.size)} page(s) in ${range}...`);
					await mapLimit([...targets], 3, (title) => {
						if (!withinBudget()) {
							return;
						}
						return pageRun.attempt(title, async () => {
							const state = await computePageAnchorState(api, title, sinceIso, options.anchorOptions, withinBudget);
							if (state.historyTruncated) {
								interrupted = true;
								logger.warn(`${c.page(title)}：运行时间到，未读完整修订历史；本段不存档。`);
								return;
							}
							if ((state.renameMap.size || state.brokenAnchors.size) && withinBudget()) {
								logAnchorChanges(title, state);
								await processTargetPage(
									api, title, state, ignoredPages, resolveVariantRenames, options, pageRun, sinceIso, false, withinBudget, configuredSubpages,
								);
							}
						}, { retryStaleWrite: false });
					});
				}
				if (targets && !interrupted && !process.exitCode) {
					return true;
				}
				warnWriteDependency('推进锚点进度', `区间 ${range} 未完成，下次从已保存的进度续跑。`);
				return false;
			} catch (error) {
				warnWriteDependency('推进锚点进度', `区间 ${range} 失败，下次从已保存的进度续跑。`);
				throw error;
			}
		},
	});
	if (!caughtUp) {
		const output = process.env.GITHUB_OUTPUT;
		await finishIncompleteAnchorScan(shouldContinue, output ? () => appendFile(output, 'anchor_continue=true\n') : undefined);
	} else if (!canStartWork()) {
		warnWriteDependency('清理讨论页锚点提示', '全部扫描区间已完成，进度已保存；已到本轮运行时限，清理留到下次。');
	} else if (!process.exitCode) {
		logger.step('Sweeping {{Broken anchors}}...');
		if (!await cleanupResolvedBrokenAnchors(api, options, pageRun, canStartWork)) {
			warnWriteDependency('清理剩余讨论页锚点提示', '扫描进度已保存；清理途中达到运行时限，剩余页面留到下次。');
		}
	}
}

async function repairAnchors(
	api: MediaWikiApi,
	targetTitle: string | undefined,
	botConfig: FixAnchorConfig,
	options: AnchorRepairOptions,
	pageRun: AnchorPageRun,
): Promise<void> {
	const ignoredPages = new Set(botConfig.ignorePages.map((t) => Parser.normalizeTitle(t).getTitle()));
	const configuredSubpages = new Set(botConfig.archiveSubpages.map((t) => Parser.normalizeTitle(t).getTitle()));
	const resolveVariantRenames = createVariantRenameResolver(api);
	const nowMs = Date.now();
	const minSinceMs = nowMs - MAX_LOOKBACK_MS;
	if (targetTitle) {
		if (ignoredPages.has(Parser.normalizeTitle(targetTitle).getTitle())) {
			logger.warn(`${c.page(targetTitle)} is excluded by ignorePages.`);
			return;
		}
		if (!isAnchorScanAllowed(targetTitle, options.skipNamespaces)) {
			logger.warn(`${c.page(targetTitle)} is in a namespace excluded from anchor repair.`);
			return;
		}
		const sinceIso = new Date(minSinceMs).toISOString();
		const state = await computePageAnchorState(api, targetTitle, sinceIso, options.anchorOptions);
		if (state.historyTruncated) {
			logger.warn(`${historyLimitMessage(targetTitle, sinceIso)}仅处理已确认的变更。`);
		}
		if (state.finalAnchors.size || state.brokenAnchors.size) {
			await processTargetPage(api, targetTitle, state, ignoredPages, resolveVariantRenames, options, pageRun, sinceIso, true, undefined, configuredSubpages);
		}
		return;
	}

	const site = options.checkpointSite ?? 'moegirl';
	const timeData = await getTimeData(TIME_KEY, site);
	const lastMs = timeData[TIME_KEY] ? Date.parse(timeData[TIME_KEY]) : NaN;
	// MediaWiki recent changes are timestamped to the second. Round down to replay
	// any boundary second from a checkpoint written by the previous implementation.
	const seconds = (time: number): number => Math.floor(time / 1000) * 1000;
	await repairAnchorWindows(
		api,
		{ options, pageRun, ignoredPages, resolveVariantRenames, configuredSubpages },
		site,
		seconds(Number.isFinite(lastMs) ? lastMs : minSinceMs),
		seconds(nowMs - 2 * 60 * 1000),
	);
}

export async function runAnchorRepair(
	api: MediaWikiApi,
	targetTitle: string | undefined,
	botConfig: FixAnchorConfig,
	options: AnchorRepairOptions,
): Promise<void> {
	const pageRun = createAnchorPageRun();
	try {
		await repairAnchors(api, targetTitle, botConfig, options, pageRun);
	} finally {
		pageRun.report();
	}
}
