import process from 'node:process';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { isFatalWikiAccessError, isGlobalReadDenied } from '#lib/api/mediaWikiApi.ts';
import { isRestrictedPageRead, warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import paginate from '#lib/api/paginate.ts';
import { isPageProtectionError, warnPageProtection } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { recordWriteFailure, markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import {
	buildConversionAliases,
	collectCategoryTree,
	fetchCGroupPrefix,
	fetchCGroupRedirects,
	fetchNoteTAArticles,
	fetchRevisionPages,
	fetchSystemConversionPages,
	fetchTemplateRedirects,
	getNoteTAGroupPlan,
	parseAllConversionPages,
	resolveGroupRules,
	verifyNoteTAAliasSnapshot,
	type ConversionPageMeta,
	type ConversionQueryResult,
	type QueryPage,
} from './collect.ts';
import {
	fetchSystemConversionIndex,
	getGroupNameFromTitle,
} from './helpers.ts';
import type { NoteTAJobHandoff } from './job-handoff.ts';
import {
	buildConversionListReport,
	buildDuplicatedVocabReport,
	fetchRevisionPage,
	NoteTAWriteError,
	processSingleNoteTAPage,
	updateConversionReport,
	type ProcessSingleNoteTAOptions,
	type UpdateReportOptions,
} from './report.ts';
import { DEFAULT_UNREGISTERED_TEMPLATE } from './talkPage.ts';

const STALE_WRITE_CODES = new Set(['editconflict', 'articleexists', 'pagedeleted']);
const PAGE_SKIP_CODES = new Set([...STALE_WRITE_CODES, 'missingtitle']);

function hasOnlyWriteCodes(error: unknown, codes: ReadonlySet<string>): error is NoteTAWriteError {
	return error instanceof NoteTAWriteError && MediaWikiApiError.is(error.cause)
		&& error.cause.errors.length > 0 && error.cause.errors.every(({ code }) => codes.has(code));
}

function isFatalNoteTAError(error: unknown): boolean {
	const original = error instanceof NoteTAWriteError ? error.cause : error;
	return isFatalWikiAccessError(original);
}

interface NoteTAPageIssue {
	title: string;
	message: string;
	skipped: boolean;
	protection?: unknown;
}

interface NoteTABatchContext {
	api: MediaWikiApi;
	pending: Set<string>;
	processPage: (page: QueryPage, signal: AbortSignal) => Promise<void>;
	canStart: () => boolean;
	controller: AbortController;
	pageIssues: NoteTAPageIssue[];
}

function matchRequestedPages(pages: QueryPage[], titlesBatch: string[], pending: Set<string>): Map<string, string[]> {
	// Preserve API order and keep the original request titles in the handoff.
	const returned = new Set(pages.flatMap(({ title }) => title ? [Parser.normalizeTitle(title).getTitle()] : []));
	const requested = new Map<string, string[]>();
	for (const title of titlesBatch) {
		const normalized = Parser.normalizeTitle(title).getTitle();
		if (!returned.has(normalized)) {
			// As before, missing or unreadable pages are not retried.
			pending.delete(title);
		} else {
			const originals = requested.get(normalized) ?? [];
			originals.push(title);
			requested.set(normalized, originals);
		}
	}
	return requested;
}

async function readNoteTABatch(titlesBatch: string[], { api, controller, canStart }: NoteTABatchContext): Promise<QueryPage[] | null> {
	if (controller.signal.aborted || !canStart()) {
		return null;
	}
	try {
		return await fetchRevisionPages(api, titlesBatch);
	} catch (error) {
		if (controller.signal.aborted) {
			return null;
		}
		if (isFatalNoteTAError(error)) {
			controller.abort();
			throw error;
		}
		console.error('Error reading NoteTA batch:', error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
		return null;
	}
}

async function processPageWithLatestRevision(
	page: QueryPage,
	title: string,
	{ api, processPage, canStart, controller: { signal } }: NoteTABatchContext,
): Promise<boolean> {
	try {
		await processPage(page, signal);
	} catch (error) {
		if (signal.aborted || !hasOnlyWriteCodes(error, STALE_WRITE_CODES)) {
			throw error;
		}
		// The old edit payload may be stale. Recompute from the latest subject
		// and discussion revisions once; never resubmit a stale replacement.
		const latest = await fetchRevisionPage(api, title);
		if (signal.aborted || !canStart()) {
			return false;
		}
		if (latest.missing) {
			throw error;
		}
		if (typeof latest.revisions?.[0]?.content !== 'string') {
			throw new Error(`无法读取最新页面内容：${title}`, { cause: error });
		}
		await processPage(latest, signal);
	}
	return true;
}

function handleNoteTAPageError(error: unknown, title: string, { controller, pageIssues }: NoteTABatchContext): boolean {
	if (controller.signal.aborted) {
		return false;
	}
	if (isFatalNoteTAError(error)) {
		controller.abort();
		throw error;
	}
	const original = error instanceof NoteTAWriteError ? error.cause : error;
	const protectedPage = isPageProtectionError(original);
	const restrictedRead = isRestrictedPageRead(original);
	const skipped = protectedPage || restrictedRead || hasOnlyWriteCodes(error, PAGE_SKIP_CODES);
	pageIssues.push({
		title: error instanceof NoteTAWriteError ? error.title : title,
		message: error instanceof Error ? error.message : String(error),
		skipped,
		...(protectedPage || restrictedRead) && { protection: original },
	});
	if (!skipped) {
		process.exitCode = 1;
	}
	return skipped;
}

async function processNoteTABatchPage(
	page: QueryPage,
	requested: Map<string, string[]>,
	ctx: NoteTABatchContext,
): Promise<void> {
	const { title } = page;
	if (!title || ctx.controller.signal.aborted || !ctx.canStart()) {
		return;
	}
	try {
		if (!await processPageWithLatestRevision(page, title, ctx)) {
			return;
		}
	} catch (error) {
		if (!handleNoteTAPageError(error, title, ctx)) {
			return;
		}
	}
	for (const original of requested.get(Parser.normalizeTitle(title).getTitle()) ?? []) {
		ctx.pending.delete(original);
	}
}

function reportNoteTAPageIssues(pageIssues: NoteTAPageIssue[]): void {
	if (!pageIssues.length) {
		return;
	}
	const skippedCount = pageIssues.filter(({ skipped }) => skipped).length;
	console.warn(`NoteTA 页面处理汇总：跳过 ${skippedCount} 页，失败 ${pageIssues.length - skippedCount} 页。`);
	for (const { title, message, skipped, protection } of pageIssues.sort((a, b) => a.title.localeCompare(b.title))) {
		if (warnPageProtection(protection, title) || warnRestrictedPageRead(protection, title)) {
			continue;
		}
		if (!skipped) {
			recordWriteFailure(title, message);
		}
		console.warn(`[${skipped ? '跳过' : '失败'}] ${title}：${message}`);
	}
}

export async function processNoteTABatches(
	api: MediaWikiApi,
	titles: string[],
	processPage: (page: QueryPage, signal: AbortSignal) => Promise<void>,
	canStart: () => boolean = () => true,
): Promise<string[]> {
	const ctx: NoteTABatchContext = {
		api, pending: new Set(titles), processPage, canStart,
		controller: new AbortController(), pageIssues: [],
	};
	const revisionChunks: string[][] = [];
	for (let i = 0; i < titles.length; i += 100) {
		revisionChunks.push(titles.slice(i, i + 100));
	}
	try {
		await mapLimit(revisionChunks, 2, async (titlesBatch) => {
			const pages = await readNoteTABatch(titlesBatch, ctx);
			if (!pages) {
				return;
			}
			const requested = matchRequestedPages(pages, titlesBatch, ctx.pending);
			await mapLimit(pages, 5, (page) => processNoteTABatchPage(page, requested, ctx));
		});
	} finally {
		reportNoteTAPageIssues(ctx.pageIssues);
	}
	return [...ctx.pending];
}

const DEFAULT_MAIN_CATEGORY = 'Category:公共转换组模块';
const TOUCHED_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

async function addExistingNoticeSubjects(api: MediaWikiApi, noticeOnly: string[], activePages: Set<string>): Promise<void> {
	await mapLimit(splitAndJoin(noticeOnly, 500), 3, async (titles) => {
		try {
			const { data } = await api.post<ConversionQueryResult>({ prop: 'info', titles }, { retry: 25 });
			for (const page of Object.values(data?.query?.pages || {})) {
				if (page?.title && !page.missing) {
					activePages.add(page.title);
				}
			}
		} catch (err) {
			if (isGlobalReadDenied(err)) {
				throw err;
			}
			console.warn('Error fetching info batch:', err instanceof Error ? err.message : String(err));
			process.exitCode = 1;
		}
	});
}

export async function selectActiveNoteTAPages(
	api: MediaWikiApi,
	noteTAPages: ReadonlyMap<string, string | undefined>,
	invalidTalkPages: ReadonlySet<string>,
	cutoffMs: number,
): Promise<string[]> {
	const activePages = new Set<string>();
	const knownSubjects = new Set<string>();
	for (const [title, touched] of noteTAPages) {
		const subject = Parser.normalizeTitle(title);
		knownSubjects.add(subject.getTitle());
		if ((touched ? Date.parse(touched) : 0) >= cutoffMs || invalidTalkPages.has(subject.toTalkPage().getTitle())) {
			activePages.add(title);
		}
	}

	// A stale notice may outlive NoteTA on its subject. Check that those subjects still exist.
	const noticeOnly = [...new Set([...invalidTalkPages].map((title) => Parser.normalizeTitle(title).toSubjectPage().getTitle()))]
		.filter((title) => !knownSubjects.has(title));
	await addExistingNoticeSubjects(api, noticeOnly, activePages);
	return [...activePages];
}

export interface RunLanguageConversionOptions {
	mainCategory?: string;
	conversionListPage: string;
	duplicatedReportPage: string;
	unregisteredTemplate?: string;
	reportOptions?: UpdateReportOptions;
	handoff?: NoteTAJobHandoff;
	noteTAOptions?: Omit<ProcessSingleNoteTAOptions, 'unregisteredTemplate' | 'validateGroupSnapshot' | 'signal'>;
}

function selectCGroupPages(pages: ConversionPageMeta[], deprecated: ReadonlySet<string>): ConversionPageMeta[] {
	const IGNORED_GROUPS = new Set(['core', 'sandbox', 'preload']);
	const groupPageMap = new Map<string, ConversionPageMeta>();
	for (const page of pages) {
		if (deprecated.has(page.title)) {
			continue;
		}
		const groupName = getGroupNameFromTitle(page.title);
		if (!groupName || IGNORED_GROUPS.has(groupName.toLowerCase())) {
			continue;
		}
		const existing = groupPageMap.get(groupName);
		if (!existing || page.ns === 828 && existing.ns !== 828) {
			groupPageMap.set(groupName, page);
		}
	}

	return [...groupPageMap.values()];
}

async function publishConversionReports(
	api: MediaWikiApi,
	conversionOfPage: Awaited<ReturnType<typeof parseAllConversionPages>>['conversionOfPage'],
	vocabOwners: Map<string, Set<string>>,
	{ conversionListPage, duplicatedReportPage, reportOptions }: RunLanguageConversionOptions,
): Promise<{ listConfirmed: boolean; duplicateConfirmed: boolean }> {
	const listReport = buildConversionListReport(conversionOfPage);
	const listConfirmed = await updateConversionReport(
		api,
		conversionListPage,
		listReport.wikitext,
		listReport.introduction,
		listReport.summary,
		reportOptions,
	);

	const dupReport = buildDuplicatedVocabReport(vocabOwners);
	const duplicateConfirmed = await updateConversionReport(
		api,
		duplicatedReportPage,
		dupReport.wikitext,
		dupReport.introduction,
		dupReport.summary,
		reportOptions,
	);
	return { listConfirmed, duplicateConfirmed };
}

/**
 * Inspect CGroup modules/templates and NoteTA usages, update conversion reports,
 * and normalize recently touched articles' NoteTA/inline conversion tags.
 */
export async function runLanguageConversionInspection(
	api: MediaWikiApi,
	{
		mainCategory = DEFAULT_MAIN_CATEGORY,
		conversionListPage,
		duplicatedReportPage,
		unregisteredTemplate = DEFAULT_UNREGISTERED_TEMPLATE,
		reportOptions,
		noteTAOptions,
		handoff,
	}: RunLanguageConversionOptions,
): Promise<void> {
	const pendingFromJob = handoff?.mode === 'repair' || handoff?.mode === 'resume' ? handoff.pending : undefined;
	const [{ active, deprecated }, modPrefix, tplPrefix, sysPages] = await Promise.all([
		collectCategoryTree(api, mainCategory),
		fetchCGroupPrefix(api, 828),
		fetchCGroupPrefix(api, 10),
		pendingFromJob ? [] : fetchSystemConversionPages(api),
	]);

	const cgroupPages = selectCGroupPages([...active, ...modPrefix, ...tplPrefix], deprecated);
	const allConversionPages = [...cgroupPages, ...sysPages];
	console.log(`Discovered ${cgroupPages.length} CGroup pages and ${sysPages.length} system conversion pages.`);

	const activeCategoryTitles = new Set(active.map((p) => Parser.normalizeTitle(p.title).getTitle()));
	const { conversionOfPage, rawGroupData, vocabOwners } = await parseAllConversionPages(
		api,
		allConversionPages,
		activeCategoryTitles,
	);

	if (!pendingFromJob) {
		const { listConfirmed, duplicateConfirmed } = await publishConversionReports(api, conversionOfPage, vocabOwners, {
			conversionListPage, duplicatedReportPage, reportOptions,
		});
		if (handoff?.mode === 'report' && (!listConfirmed || !duplicateConfirmed)) {
			markTaskIncomplete('发布字词转换报告', '未确认两份报告均已更新或无需改动，跳过 NoteTA 修复。');
			return;
		}
	}

	const noteTATemplates = await fetchTemplateRedirects(api, 'Template:NoteTA');
	const invalidTalkPages = new Set<string>();
	for await (const data of paginate(api, { list: 'embeddedin', eititle: unregisteredTemplate, eilimit: 'max' })) {
		for (const item of data?.query?.embeddedin || []) {
			if (item.title && Parser.normalizeTitle(item.title).isTalkPage()) {
				invalidTalkPages.add(Parser.normalizeTitle(item.title).getTitle());
			}
		}
	}

	let activeNoteTAPages = pendingFromJob;
	if (!activeNoteTAPages) {
		const noteTAPages = await fetchNoteTAArticles(api, noteTATemplates);
		console.log(`Found ${noteTAPages.size} NoteTA article(s), filtering by touched >= 90 days...`);
		activeNoteTAPages = await selectActiveNoteTAPages(api, noteTAPages, invalidTalkPages, Date.now() - TOUCHED_LOOKBACK_MS);
	}

	if (process.exitCode || !activeNoteTAPages.length) {
		return;
	}
	if (handoff?.mode === 'report') {
		await handoff.send(activeNoteTAPages);
		console.info(`Passed ${activeNoteTAPages.length} NoteTA pages to the repair job.`);
		return;
	}

	const redirectQueryTitles = [
		...cgroupPages.map((p) => p.title),
		...cgroupPages
			.filter((p) => p.ns === 828)
			.map((p) => `Template:CGroup/${getGroupNameFromTitle(p.title)}`),
	];
	const [wikiRedirects, systemConversion] = await Promise.all([
		fetchCGroupRedirects(api, redirectQueryTitles),
		fetchSystemConversionIndex(),
	]);
	const { groupRules, redirectAliases } = resolveGroupRules(rawGroupData, wikiRedirects);
	const moduleTitles = new Set([
		...modPrefix.map((page) => page.title),
		...active.filter((page) => page.ns === 828).map((page) => page.title),
	].map((title) => Parser.normalizeTitle(title).getTitle()));
	const noteTAPlan = getNoteTAGroupPlan(rawGroupData, groupRules, redirectAliases, moduleTitles, wikiRedirects);

	const groupAlias = await buildConversionAliases(
		api,
		[...Object.keys(groupRules), ...Object.keys(redirectAliases)],
		redirectAliases,
	);

	console.log(`Checking ${activeNoteTAPages.length} recently touched NoteTA article(s) in batches of 100...`);

	const pageOptions: ProcessSingleNoteTAOptions = {
		...noteTAOptions,
		unregisteredTemplate,
		validateGroupSnapshot: (groups) => verifyNoteTAAliasSnapshot(api, groups, noteTAPlan.aliasChecks),
	};
	const pending = await processNoteTABatches(api, activeNoteTAPages, (page, signal) => processSingleNoteTAPage(
		api,
		page,
		noteTAPlan.rules,
		groupAlias,
		invalidTalkPages,
		systemConversion,
		noteTATemplates,
		{ ...pageOptions, signal },
	), handoff?.canStart);
	if (!handoff || process.exitCode || !pending.length) {
		return;
	}
	if (handoff.mode === 'resume') {
		console.warn(`NoteTA follow-up reached the budget with ${pending.length} pages remaining; no second handoff.`);
	} else {
		await handoff.send(pending);
		console.info(`Passed ${pending.length} pending NoteTA pages to the follow-up job.`);
	}
}
