import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { isGlobalReadDenied } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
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
} from './collect.ts';
import {
	fetchSystemConversionIndex,
	getGroupNameFromTitle,
} from './helpers.ts';
import {
	buildConversionListReport,
	buildDuplicatedVocabReport,
	processSingleNoteTAPage,
	updateConversionReport,
	type ProcessSingleNoteTAOptions,
	type UpdateReportOptions,
} from './report.ts';
import { DEFAULT_UNREGISTERED_TEMPLATE } from './talkPage.ts';

const DEFAULT_MAIN_CATEGORY = 'Category:公共转换组模块';
const TOUCHED_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

export interface RunLanguageConversionOptions {
	mainCategory?: string;
	conversionListPage: string;
	duplicatedReportPage: string;
	unregisteredTemplate?: string;
	reportOptions?: UpdateReportOptions;
	noteTAOptions?: Omit<ProcessSingleNoteTAOptions, 'unregisteredTemplate' | 'validateGroupSnapshot'>;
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
	}: RunLanguageConversionOptions,
): Promise<void> {
	const [{ active, deprecated }, modPrefix, tplPrefix, sysPages, systemConversion, noteTATemplates] = await Promise.all([
		collectCategoryTree(api, mainCategory),
		fetchCGroupPrefix(api, 828),
		fetchCGroupPrefix(api, 10),
		fetchSystemConversionPages(api),
		fetchSystemConversionIndex(),
		fetchTemplateRedirects(api, 'Template:NoteTA'),
	]);

	const IGNORED_GROUPS = new Set(['core', 'sandbox', 'preload']);
	const groupPageMap = new Map<string, ConversionPageMeta>();
	for (const page of [...active, ...modPrefix, ...tplPrefix]) {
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

	const cgroupPages = [...groupPageMap.values()];
	const allConversionPages = [...cgroupPages, ...sysPages];
	console.log(`Discovered ${cgroupPages.length} CGroup pages and ${sysPages.length} system conversion pages.`);

	const activeCategoryTitles = new Set(active.map((p) => Parser.normalizeTitle(p.title).title));
	const { conversionOfPage, rawGroupData, vocabOwners } = await parseAllConversionPages(
		api,
		allConversionPages,
		activeCategoryTitles,
	);
	const redirectQueryTitles = [
		...cgroupPages.map((p) => p.title),
		...cgroupPages
			.filter((p) => p.ns === 828)
			.map((p) => `Template:CGroup/${getGroupNameFromTitle(p.title)}`),
	];
	const wikiRedirects = await fetchCGroupRedirects(api, redirectQueryTitles);
	const { groupRules, redirectAliases } = resolveGroupRules(rawGroupData, wikiRedirects);
	const moduleTitles = new Set([
		...modPrefix.map((page) => page.title),
		...active.filter((page) => page.ns === 828).map((page) => page.title),
	].map((title) => Parser.normalizeTitle(title).title));
	const noteTAPlan = getNoteTAGroupPlan(rawGroupData, groupRules, redirectAliases, moduleTitles, wikiRedirects);

	const groupAlias = await buildConversionAliases(
		api,
		[...Object.keys(groupRules), ...Object.keys(redirectAliases)],
		redirectAliases,
	);

	const listReport = buildConversionListReport(conversionOfPage);
	await updateConversionReport(
		api,
		conversionListPage,
		listReport.wikitext,
		listReport.introduction,
		listReport.summary,
		reportOptions,
	);

	const dupReport = buildDuplicatedVocabReport(vocabOwners);
	await updateConversionReport(
		api,
		duplicatedReportPage,
		dupReport.wikitext,
		dupReport.introduction,
		dupReport.summary,
		reportOptions,
	);

	const invalidTalkPages = new Set<string>();
	for await (const data of paginate(api, { list: 'embeddedin', eititle: unregisteredTemplate, eilimit: 'max' })) {
		for (const item of data?.query?.embeddedin || []) {
			if (item.title && Parser.normalizeTitle(item.title).isTalkPage()) {
				invalidTalkPages.add(Parser.normalizeTitle(item.title).title);
			}
		}
	}

	const noteTAPages = await fetchNoteTAArticles(api, noteTATemplates);
	const candidatePages = [
		...new Set([
			...noteTAPages,
			...Array.from(invalidTalkPages, (talkTitle) => Parser.normalizeTitle(talkTitle).toSubjectPage().title),
		]),
	];
	console.log(`Found ${noteTAPages.length} NoteTA article(s), filtering by touched >= 90 days...`);

	const cutoffMs = Date.now() - TOUCHED_LOOKBACK_MS;
	const activeNoteTAPages: string[] = [];
	await mapLimit(splitAndJoin(candidatePages, 500), 3, async (titlesBatch) => {
		try {
			const { data } = await api.post<ConversionQueryResult>({ prop: 'info', titles: titlesBatch }, { retry: 25 });
			for (const page of Object.values(data?.query?.pages || {})) {
				if (!page?.title || page.missing) {
					continue;
				}
				const talkTitle = Parser.normalizeTitle(page.title).toTalkPage().title;
				const touchedMs = page.touched ? Date.parse(page.touched) : 0;
				if (touchedMs >= cutoffMs || invalidTalkPages.has(talkTitle)) {
					activeNoteTAPages.push(page.title);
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

	console.log(`Checking ${activeNoteTAPages.length} recently touched NoteTA article(s) in batches of 100...`);

	const revisionChunks = Array.from(
		{ length: Math.ceil(activeNoteTAPages.length / 100) },
		(_, idx) => activeNoteTAPages.slice(idx * 100, (idx + 1) * 100),
	);
	const pageOptions: ProcessSingleNoteTAOptions = {
		...noteTAOptions,
		unregisteredTemplate,
		validateGroupSnapshot: (groups) => verifyNoteTAAliasSnapshot(api, groups, noteTAPlan.aliasChecks),
	};
	await mapLimit(revisionChunks, 2, async (titlesBatch) => {
		try {
			const pages = await fetchRevisionPages(api, titlesBatch, 'ids|content');
			await mapLimit(
				pages,
				5,
				(page) => processSingleNoteTAPage(
					api,
					page,
					noteTAPlan.rules,
					groupAlias,
					invalidTalkPages,
					systemConversion,
					noteTATemplates,
					pageOptions,
				),
			);
		} catch (err) {
			if (isGlobalReadDenied(err)) {
				throw err;
			}
			console.error('Error processing NoteTA batch:', err instanceof Error ? err.message : String(err));
			process.exitCode = 1;
		}
	});
}
