import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { assertEditSuccess, postWithTokenOrSkipProtected, queryWithRetry } from '#lib/api/retry.ts';
import { deniesBotEdit } from '#lib/wiki/bots.ts';
import { saveOrDeleteTalkPage } from '#lib/wiki/deletePage.ts';
import { resolveSimplifiedGroupNames } from './aliases.ts';
import type { ConversionEntry, ConversionQueryResult, QueryPage } from './collect.ts';
import { processNoteTAArticle, type SystemConversionIndex } from './helpers.ts';
import { DEFAULT_UNREGISTERED_TEMPLATE, updateInvalidCGroupTalkPage } from './talkPage.ts';

const DEFAULT_TAGS = 'Bot';
const MAX_VOCAB_LIST = 500;

export interface UpdateReportOptions {
	introPrefix?: string;
	categories?: string[];
	allowCreate?: boolean;
	tags?: string | null;
	formatSummary?: (summary: string) => string;
	deniesEdit?: (content: string) => boolean;
}

export interface ProcessSingleNoteTAOptions {
	deniesEdit?: (content: string, notification?: boolean) => boolean;
	tags?: string | null;
	formatSummary?: (summary: string) => string;
	formatDeleteReason?: (reason: string) => string;
	unregisteredTemplate?: string;
	validateGroupSnapshot?: (groups: ReadonlySet<string>) => Promise<boolean>;
	signal?: AbortSignal;
}

async function editPage(api: MediaWikiApi, params: MwApiParams, signal?: AbortSignal) {
	signal?.throwIfAborted();
	const res = await api.postWithToken('csrf', params, { retry: 25, signal });
	assertEditSuccess(res.data);
	return res;
}

export async function fetchRevisionPage(api: MediaWikiApi, title: string): Promise<QueryPage> {
	const { data } = await queryWithRetry<ConversionQueryResult>(
		api,
		{ prop: 'revisions', titles: title, rvprop: 'ids|content' },
		{ label: `NoteTA revisions: ${title}` },
	);
	const page = Object.values(data?.query?.pages || {})[0];
	if (!page?.title) {
		throw new Error(`无法读取页面：${title}`);
	}
	return page;
}

function requireBaseRevision(page: QueryPage): number {
	const revid = page.revisions?.[0]?.revid;
	if (typeof revid !== 'number' || !Number.isSafeInteger(revid) || revid <= 0) {
		throw new Error(`缺少编辑基准版本：${page.title}`);
	}
	return revid;
}

function stripReportTimestampLine(wikitext: string): string {
	return wikitext
		.replace(/^\* 生成时间：.*$/m, '')
		.replace(/\r\n/g, '\n')
		.trim();
}

export async function updateConversionReport(
	api: MediaWikiApi,
	title: string,
	reportWikitext: string,
	introduction: string,
	summary: string,
	{
		introPrefix = '[[U:星海-interfacebot|机器人]]',
		categories = ['Category:萌娘百科数据报告'],
		allowCreate = false,
		tags = DEFAULT_TAGS,
		formatSummary,
		deniesEdit,
	}: UpdateReportOptions = {},
): Promise<boolean> {
	const categoryBlock = categories.length ? `\n\n${categories.map((cat) => `[[${cat}]]`).join('\n')}` : '';
	const text = `* 本页面为${introPrefix}生成的${introduction}
* 生成时间：{{subst:#time:Y年n月j日 (D) H:i (T)}}｜{{subst:#time:Y年n月j日 (D) H:i (T)|||1}}

-{
${reportWikitext}
}-${categoryBlock}`;

	const page = await fetchRevisionPage(api, title);
	const isMissing = allowCreate && Boolean(page.missing);
	const existingContent = isMissing ? '' : page.revisions?.[0]?.content;
	if (typeof existingContent !== 'string') {
		throw new Error(`无法读取报告内容：${title}`);
	}
	if (deniesEdit?.(existingContent)) {
		return false;
	}
	if (!isMissing && stripReportTimestampLine(existingContent) === stripReportTimestampLine(text)) {
		console.log(`Skipped ${title}: report content unchanged.`);
		return true;
	}

	const params: MwApiParams = {
		action: 'edit',
		title,
		text,
		summary: formatSummary ? formatSummary(summary) : summary,
		bot: true,
		...isMissing ? { createonly: true } : { baserevid: requireBaseRevision(page), nocreate: true },
		watchlist: 'nochange',
	};
	if (tags) {
		params.tags = tags;
	}

	return await postWithTokenOrSkipProtected(api, 'csrf', params, { retry: 25 }) !== undefined;
}

export function buildConversionListReport(conversionOfPage: Record<string, ConversionEntry>): {
	wikitext: string;
	introduction: string;
	summary: string;
} {
	const listRows = Object.entries(conversionOfPage)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([title, info]) => {
			const count = info.vocabularies.length;
			const statusPrefix = info.error
				? `<span style="color:red">'''${info.error}'''</span>`
				: info.redirectTo
					? `Redirect to → [[${info.redirectTo}]]${count > 0 ? '\n\n' : ''}`
					: info.transclusions.length
						? `嵌入转换组 ${info.transclusions.join(', ')} `
						: '';
			const detail = count > MAX_VOCAB_LIST
				? '<span style="color:#F61">\'\'\'字词过多，割爱\'\'\'</span>'
				: info.vocabularies.join('; ');
			return `|-\n| [[${title}]] || ${count || !info.error && !info.redirectTo ? count : ''} || data-sort-value="${count}"|${statusPrefix}${detail}`;
		});
	const overLimitCount = Object.values(conversionOfPage).filter((i) => i.vocabularies.length > MAX_VOCAB_LIST).length;
	return {
		wikitext: `{| class="wikitable sortable"\n|-\n! 公共转换组页面 !! # !! 定义的词汇\n${listRows.join('\n')}\n|}`,
		introduction: `公共转换组各页面包含字词：总计 ${listRows.length} 个公共转换组页面。${overLimitCount > 0 ? `其中 ${overLimitCount} 个公共转换组字词过多，割爱。` : ''}`,
		summary: `${listRows.length}个公共转换组页面`,
	};
}

export function buildDuplicatedVocabReport(vocabOwners: Map<string, Set<string>>): {
	wikitext: string;
	introduction: string;
	summary: string;
} {
	const dupRows: Array<[string, string]> = [];
	for (const [vocab, owners] of vocabOwners) {
		if (owners.size > 1) {
			const pagesList = [...owners].sort().map((p) => `[[${p}]]`);
			dupRows.push([vocab, `|-\n| ${vocab} || data-sort-value="${pagesList.length}"|${pagesList.length}: ${pagesList.join(', ')}`]);
		}
	}
	dupRows.sort(([a], [b]) => a.localeCompare(b));
	return {
		wikitext: dupRows.length
			? `{| class="wikitable sortable"\n|-\n! 重复出现的词汇 !! 定义于公共转换组页面\n${dupRows.map(([, row]) => row).join('\n')}\n|}`
			: "* '''太好了！无重复词汇。'''",
		introduction: `出现在多个不同公共转换组中的词汇：总计 ${dupRows.length} 个词汇。`,
		summary: `${dupRows.length}个重复词汇`,
	};
}

export class NoteTAWriteError extends Error {
	readonly title: string;

	constructor(title: string, original: unknown) {
		super(original instanceof Error ? original.message : String(original), { cause: original });
		this.title = title;
	}
}

async function writeNoteTAPage(title: string, write: () => Promise<unknown>): Promise<void> {
	try {
		await write();
	} catch (error) {
		throw new NoteTAWriteError(title, error);
	}
}

type DiscussionOptions = Required<Pick<ProcessSingleNoteTAOptions, 'deniesEdit' | 'unregisteredTemplate'>> & ProcessSingleNoteTAOptions;

async function updateNoteTADiscussion(
	api: MediaWikiApi,
	talkTitle: string,
	unregisteredGroups: string[],
	{ deniesEdit, tags, formatSummary, formatDeleteReason, unregisteredTemplate, signal }: DiscussionOptions,
): Promise<void> {
	signal?.throwIfAborted();
	const talkPage = await fetchRevisionPage(api, talkTitle);
	const talkContent = talkPage.missing ? '' : talkPage.revisions?.[0]?.content;
	if (typeof talkContent !== 'string') {
		throw new Error(`无法读取讨论页内容：${talkTitle}`);
	}
	if (talkContent && deniesEdit(talkContent, unregisteredGroups.length > 0)) {
		return;
	}
	if (!talkContent && !unregisteredGroups.length) {
		return;
	}

	const talkRes = updateInvalidCGroupTalkPage(talkContent, unregisteredGroups, unregisteredTemplate);
	if (!talkRes.changed) {
		return;
	}

	const templateRef = `{{${Parser.normalizeTitle(unregisteredTemplate, 10).main}}}`;
	const rawTalkSummary = talkRes.removed
		? `移除${templateRef}`
		: `标记未登记的公共转换组：${unregisteredGroups.join('、')}`;
	const rawDeleteReason = `CGroup已全部修复，移除${templateRef}并删除空白讨论页`;
	await writeNoteTAPage(talkTitle, () => saveOrDeleteTalkPage(api, {
		title: talkTitle,
		content: talkRes.content,
		baseRevisionId: talkPage.missing ? undefined : requireBaseRevision(talkPage),
		allowDelete: talkRes.removed,
		summary: formatSummary ? formatSummary(rawTalkSummary) : rawTalkSummary,
		deleteReason: formatDeleteReason?.(rawDeleteReason) ?? rawDeleteReason,
		tags,
		signal,
	}));
}

export async function processSingleNoteTAPage(
	api: MediaWikiApi,
	page: QueryPage,
	groupRules: Record<string, string[]>,
	groupAlias: Record<string, string>,
	invalidTalkPages: Set<string>,
	systemConversion: SystemConversionIndex | null = null,
	noteTATemplates: Iterable<string> = ['Template:NoteTA'],
	{
		deniesEdit = (content, notification) => deniesBotEdit(content, '星海-interfacebot', notification),
		tags = DEFAULT_TAGS,
		formatSummary,
		formatDeleteReason = formatSummary,
		unregisteredTemplate = DEFAULT_UNREGISTERED_TEMPLATE,
		validateGroupSnapshot,
		signal,
	}: ProcessSingleNoteTAOptions = {},
): Promise<void> {
	signal?.throwIfAborted();
	const pageTitle = page.title;
	const content = page?.revisions?.[0]?.content;
	if (!pageTitle || !content || deniesEdit(content)) {
		return;
	}

	const articleOptions = {
		groupRules,
		groupAlias,
		noteTATemplates,
		systemConversion,
	};
	let result = processNoteTAArticle(content, articleOptions);
	if (result.unregisteredGroups.length) {
		const simplified = await resolveSimplifiedGroupNames(api, result.unregisteredGroups, groupRules);
		if (Object.keys(simplified).length) {
			const resolvedAliases = Object.assign(Object.create(null) as Record<string, string>, groupAlias, simplified);
			result = processNoteTAArticle(content, { ...articleOptions, groupAlias: resolvedAliases });
		}
	}
	const talkTitle = Parser.normalizeTitle(pageTitle).toTalkPage().getTitle();
	const needsTalkCheck = result.unregisteredGroups.length > 0 || invalidTalkPages.has(talkTitle);
	if ((result.changed || needsTalkCheck) && validateGroupSnapshot && !await validateGroupSnapshot(result.usedGroups)) {
		console.warn(`跳过 ${pageTitle}：公共转换组别名来源已变化或无法确认。`);
		return;
	}
	if (result.changed) {
		const rawSummary = result.summaryParts.join('；');
		const params: MwApiParams = {
			action: 'edit',
			title: pageTitle,
			text: result.content,
			summary: formatSummary ? formatSummary(rawSummary) : rawSummary,
			bot: true,
			minor: true,
			baserevid: requireBaseRevision(page),
			nocreate: true,
			watchlist: 'nochange',
		};
		if (tags) {
			params.tags = tags;
		}
		await writeNoteTAPage(pageTitle, async () => {
			const { data } = await editPage(api, params, signal);
			console.log(JSON.stringify(data));
		});
	}

	if (!needsTalkCheck) {
		return;
	}

	await updateNoteTADiscussion(api, talkTitle, result.unregisteredGroups, {
		deniesEdit, tags, formatSummary, formatDeleteReason, unregisteredTemplate, signal,
	});
}
