import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import logger from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { classifyChineseCandidates } from './lib/language-tag-cjc.ts';
import {
	buildLanguageTagReport,
	findSuspiciousLanguageTags,
	languageTagReportMarker,
	languageTagTemplates,
	modelFinding,
	resolveLanguageTemplateRules,
	type LanguageTemplatePage,
	type LanguageTagModelCandidate,
	type LanguageTagReportPage,
} from './lib/language-tag-report.ts';

interface Revision {
	revid?: number;
	content?: string;
}

interface Page {
	pageid: number;
	title: string;
	ns?: number;
	missing?: boolean;
	revisions?: Revision[];
}

const reportTitle = '萌娘百科:疑似错误语言标记报告';
Parser.config = 'moegirl';

await runTask('Report/languageTags', async () => {
	const api = await createAndLogin('zh', 'ibot');
	const templates: LanguageTemplatePage[] = [];
	for await (const { query } of paginate<{ query?: { pages?: LanguageTemplatePage[] } }>(api, {
		action: 'query',
		titles: languageTagTemplates,
		prop: 'redirects',
		rdnamespace: '10',
		rdlimit: 'max',
		formatversion: 2,
	})) {
		templates.push(...query?.pages ?? []);
	}
	const rules = resolveLanguageTemplateRules(templates);
	if (!rules.size) {
		throw new Error('未读取到任何语言模板，停止生成报告。');
	}
	logger.info(`从站内确认 ${rules.size} 个语言模板及重定向。`);
	const seen = new Set<number>();
	const pages: LanguageTagReportPage[] = [];
	const pending = new Map<string, Array<{ page: LanguageTagReportPage; candidate: LanguageTagModelCandidate }>>();
	let scanned = 0;
	for (const titles of splitAndJoin([...rules.keys()], 50)) {
		for await (const { query } of paginateReadableRevisions<{ query?: { pages?: Page[] } }>(api, {
			action: 'query',
			generator: 'transcludedin',
			titles,
			gtinamespace: '0',
			gtishow: '!redirect',
			gtilimit: 'max',
			prop: 'revisions',
			rvprop: 'content',
			formatversion: 2,
		})) {
			for (const { pageid, title, ns, revisions } of query?.pages ?? []) {
				const content = revisions?.[0]?.content;
				if (ns !== 0 || !Number.isSafeInteger(pageid) || pageid <= 0 || seen.has(pageid) || typeof content !== 'string') {
					continue;
				}
				seen.add(pageid);
				scanned++;
				const candidates: LanguageTagModelCandidate[] = [];
				const findings = findSuspiciousLanguageTags(content, rules, candidates);
				const page = { pageid, title, findings };
				if (findings.length || candidates.length) {
					pages.push(page);
				}
				for (const candidate of candidates) {
					const entries = pending.get(candidate.text) ?? [];
					entries.push({ page, candidate });
					pending.set(candidate.text, entries);
				}
			}
		}
	}
	if (!scanned) {
		throw new Error('未读取到任何候选条目，停止生成报告。');
	}
	const candidates = [...pending.keys()];
	logger.info(`检查 ${scanned} 个条目；${candidates.length} 个不同的纯汉字片段交给模型。`);
	const predictions = await classifyChineseCandidates(candidates);
	for (const [index, prediction] of predictions.entries()) {
		if (prediction) {
			for (const { page, candidate } of pending.get(candidates[index]) ?? []) {
				page.findings.push(modelFinding(candidate, prediction));
			}
		}
	}
	const findings = pages.filter((page) => page.findings.length);
	logger.info(`${findings.length} 个条目命中。`);
	const text = buildLanguageTagReport(findings, scanned);

	const { data } = await api.post<{ query?: { pages?: Page[] } }>({
		action: 'query',
		titles: reportTitle,
		prop: 'revisions',
		rvprop: 'ids|content',
		formatversion: 2,
	});
	const report = data?.query?.pages?.[0];
	const baseline = report?.revisions?.[0];
	if (!report || !report.missing && (!baseline?.revid || !baseline.content?.startsWith(languageTagReportMarker))) {
		throw new Error('报告页无法读取或已有其他内容，未覆盖。');
	}
	if (baseline?.content === text) {
		logger.info('报告内容未变化，跳过编辑。');
		return;
	}
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title: reportTitle,
		...report.missing ? { createonly: true } : { baserevid: baseline?.revid, nocreate: true },
		text,
		summary: '更新疑似错误语言标记报告',
		bot: true,
		notminor: true,
		tags: 'Bot',
		watchlist: 'nochange',
	});
});
