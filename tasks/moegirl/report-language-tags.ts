import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { fetchReadableRevisionPages } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { editTimeData, getTimeData } from '#lib/runtime/lastTime.ts';
import logger from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { classifyChineseCandidates } from './lib/language-tag-cjc.ts';
import {
	getLanguageTagCutoff,
	languageTagRulesKey,
	mergeLanguageTagFindings,
	needsLanguageTagScan,
	readLanguageTagSnapshot,
	saveLanguageTagSnapshot,
	type LanguageTagPage,
} from './lib/language-tag-incremental.ts';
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

const timeKey = 'report-language-tags';
const reportTitle = '萌娘百科:疑似错误语言标记报告';
Parser.config = 'moegirl';

await runTask('Report/languageTags', async () => {
	const api = await createAndLogin('zh', 'ibot');
	const [timeData, snapshot, { data }] = await Promise.all([
		getTimeData(undefined, undefined, true),
		readLanguageTagSnapshot(),
		api.post<{ curtimestamp?: string; query?: { pages?: LanguageTagPage[] } }>({
			action: 'query',
			titles: reportTitle,
			prop: 'revisions',
			rvprop: 'ids|content',
			curtimestamp: true,
			formatversion: 2,
		}),
	]);
	const start = data?.curtimestamp;
	const report = data?.query?.pages?.[0];
	const baseline = report?.revisions?.[0];
	if (!start || !Number.isFinite(Date.parse(start))) {
		throw new Error('未取得萌百服务器时间，停止生成报告。');
	}
	if (!report || !report.missing && (!baseline?.revid || !baseline.content?.startsWith(languageTagReportMarker))) {
		throw new Error('报告页无法读取或已有其他内容，未覆盖。');
	}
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
	const key = languageTagRulesKey(rules);
	const stored = snapshot.data?.rulesKey === key ? snapshot.data : undefined;
	const cutoff = getLanguageTagCutoff(timeData[timeKey], start, stored?.rulesKey, key);
	const current = new Map<number, LanguageTagPage>();
	for (const titles of splitAndJoin([...rules.keys()], 50)) {
		for await (const { query } of paginate<{ query?: { pages?: LanguageTagPage[] } }>(api, {
			action: 'query',
			generator: 'transcludedin',
			titles,
			gtinamespace: '0',
			gtishow: '!redirect',
			gtilimit: 'max',
			prop: 'revisions',
			rvprop: 'timestamp',
			formatversion: 2,
		})) {
			for (const page of query?.pages ?? []) {
				if (page.ns === 0 && Number.isSafeInteger(page.pageid) && page.pageid > 0 && !page.missing) {
					const previous = current.get(page.pageid);
					if (!previous || (page.revisions?.[0]?.timestamp ?? '') > (previous.revisions?.[0]?.timestamp ?? '')) {
						current.set(page.pageid, page);
					}
				}
			}
		}
	}
	if (!current.size) {
		throw new Error('未读取到任何候选条目，停止生成报告。');
	}
	const selected = [...current.values()].filter((page) => needsLanguageTagScan(page, cutoff)).map(({ pageid }) => pageid);
	logger.info(`候选 ${current.size} 个条目，${cutoff === undefined ? '全量' : '增量'}读取其中 ${selected.length} 个条目的源代码。`);
	const pages: LanguageTagReportPage[] = [];
	const processed = new Set<number>();
	const pending = new Map<string, Array<{ page: LanguageTagReportPage; candidate: LanguageTagModelCandidate }>>();
	for (const pageids of splitAndJoin(selected, 50)) {
		const revisions = await fetchReadableRevisionPages<LanguageTagPage>(api, {
			action: 'query',
			pageids,
			prop: 'revisions',
			rvprop: 'content',
			formatversion: 2,
		});
		for (const { pageid, title, ns, missing, redirect, revisions: latest } of revisions) {
			if (!current.has(pageid) || processed.has(pageid)) {
				continue;
			}
			if (missing || redirect || typeof ns === 'number' && ns !== 0) {
				current.delete(pageid);
				processed.add(pageid);
				continue;
			}
			const content = latest?.[0]?.content;
			if (typeof content !== 'string') {
				continue;
			}
			processed.add(pageid);
			const candidates: LanguageTagModelCandidate[] = [];
			const findings = findSuspiciousLanguageTags(content, rules, candidates);
			const page = { pageid, title, findings };
			pages.push(page);
			for (const candidate of candidates) {
				const entries = pending.get(candidate.text) ?? [];
				entries.push({ page, candidate });
				pending.set(candidate.text, entries);
			}
		}
	}
	const incomplete = processed.size < selected.length;

	const candidates = [...pending.keys()];
	logger.info(`检查 ${pages.length} 个条目；${candidates.length} 个不同的纯汉字片段交给模型。`);
	const predictions = await classifyChineseCandidates(candidates);
	for (const [index, prediction] of predictions.entries()) {
		if (prediction) {
			for (const { page, candidate } of pending.get(candidates[index]) ?? []) {
				page.findings.push(modelFinding(candidate, prediction));
			}
		}
	}
	const findings = mergeLanguageTagFindings(stored, current, pages);
	const text = buildLanguageTagReport(findings, current.size);
	if (baseline?.content === text) {
		logger.info('报告内容未变化，跳过编辑。');
	} else {
		const result = await safePostWithToken(api, 'csrf', {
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
		if (!result) {
			return;
		}
	}
	if (incomplete) {
		logger.warn('有条目无法读取，本次不更新巡查数据或推进时间。');
		return;
	}
	await saveLanguageTagSnapshot(snapshot.file, findings, key);
	await editTimeData(timeKey, start, undefined, undefined, true);
});
