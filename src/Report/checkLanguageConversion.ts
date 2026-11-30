import process from 'process';
import Parser from 'wikiparser-node';
import mapLimit from '../utils/common/concurrency.ts';
import { runTask } from '../utils/common/runTask.ts';
import splitAndJoin from '../utils/common/splitAndJoin.ts';
import {
	buildConversionAliases,
	collectCategoryTree,
	fetchCGroupPrefix,
	fetchCGroupRedirects,
	fetchNoteTAArticles,
	fetchRevisionPages,
	fetchSystemConversionPages,
	fetchTemplateRedirects,
	parseAllConversionPages,
	resolveGroupRules,
	type ConversionPageMeta,
	type ConversionQueryResult,
} from '../utils/conversion/collect.ts';
import {
	fetchSystemConversionIndex,
	getGroupNameFromTitle,
} from '../utils/conversion/index.ts';
import {
	buildConversionListReport,
	buildDuplicatedVocabReport,
	processSingleNoteTAPage,
	updateConversionReport,
} from '../utils/conversion/report.ts';
import { createAndLogin } from '../utils/core/createApi.ts';
import { isGlobalReadDenied } from '../utils/core/mediaWikiApi.ts';
import paginate from '../utils/core/paginate.ts';

Parser.config = 'moegirl';

const MAIN_CATEGORY = 'Category:公共转换组模块';
const CONVERSION_LIST_PAGE = '萌娘百科:字词转换处理报告/各页面包含字词';
const DUPLICATED_REPORT_PAGE = '萌娘百科:字词转换处理报告/重复字词报告';
const UNREGISTERED_TEMPLATE = 'Template:Invalid CGroup';
const TOUCHED_LOOKBACK_MS = 90 * 24 * 60 * 60 * 1000;

await runTask('Report/checkLanguageConversion', async () => {
	const api = await createAndLogin('zh', 'ibot');

	const [{ active, deprecated }, modPrefix, tplPrefix, sysPages, systemConversion, noteTATemplates] = await Promise.all([
		collectCategoryTree(api, MAIN_CATEGORY),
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

	const groupAlias = await buildConversionAliases(
		api,
		[...Object.keys(groupRules), ...Object.keys(redirectAliases)],
		redirectAliases,
	);

	const listReport = buildConversionListReport(conversionOfPage);
	await updateConversionReport(api, CONVERSION_LIST_PAGE, listReport.wikitext, listReport.introduction, listReport.summary);

	const dupReport = buildDuplicatedVocabReport(vocabOwners);
	await updateConversionReport(api, DUPLICATED_REPORT_PAGE, dupReport.wikitext, dupReport.introduction, dupReport.summary);

	const invalidTalkPages = new Set<string>();
	for await (const data of paginate(api, { list: 'embeddedin', eititle: UNREGISTERED_TEMPLATE, eilimit: 'max' })) {
		for (const item of data?.query?.embeddedin || []) {
			if (item.title && Parser.normalizeTitle(item.title).isTalkPage()) {
				invalidTalkPages.add(Parser.normalizeTitle(item.title).title);
			}
		}
	}

	const noteTAPages = await fetchNoteTAArticles(api, noteTATemplates);
	console.log(`Found ${noteTAPages.length} NoteTA article(s), filtering by touched >= 90 days...`);

	const cutoffMs = Date.now() - TOUCHED_LOOKBACK_MS;
	const activeNoteTAPages: string[] = [];
	await mapLimit(splitAndJoin(noteTAPages, 500), 3, async (titlesBatch) => {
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
	await mapLimit(revisionChunks, 2, async (titlesBatch) => {
		try {
			const pages = await fetchRevisionPages(api, titlesBatch, 'ids|content');
			await mapLimit(
				pages,
				5,
				(page) => processSingleNoteTAPage(
					api,
					page,
					groupRules,
					groupAlias,
					invalidTalkPages,
					systemConversion,
					noteTATemplates,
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

});
