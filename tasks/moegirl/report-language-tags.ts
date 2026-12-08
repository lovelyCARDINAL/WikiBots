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
	isLanguageTagNamespace,
	isValidLanguageTagPageId,
	languageTagNamespaces,
	languageTagRulesKey,
	mergeLanguageTagFindings,
	needsLanguageTagScan,
	readLanguageTagSnapshot,
	reportBelongsToLanguageBot,
	saveLanguageTagSnapshot,
	type LanguageTagPage,
} from './lib/language-tag-incremental.ts';
import {
	buildLanguageTagReport,
	findSuspiciousLanguageTags,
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
		api.post<{ curtimestamp?: string; query?: { pages?: LanguageTagPage[]; userinfo?: { name?: string } } }>({
			action: 'query',
			titles: reportTitle,
			prop: 'revisions',
			rvprop: 'ids|content|user',
			meta: 'userinfo',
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
	if (!report || !report.missing && (!isValidLanguageTagPageId(report.pageid) || !baseline?.revid || typeof baseline.content !== 'string')) {
		throw new Error('报告页或其修订无法读取，未覆盖。');
	}
	if (!report.missing) {
		const bot = data?.query?.userinfo?.name;
		if (!reportBelongsToLanguageBot(report, snapshot.data?.reportPageId, bot)) {
			// No trusted page ID yet. Check the most recent revision authored by
			// the bot rather than trusting a public marker added by any editor.
			const history = bot && (await api.post<{ query?: { pages?: LanguageTagPage[] } }>({
				action: 'query',
				pageids: String(report.pageid),
				prop: 'revisions',
				rvuser: bot,
				rvlimit: 1,
				rvprop: 'user|content',
				formatversion: 2,
			})).data?.query?.pages?.[0];
			if (!history || history.pageid !== report.pageid || !reportBelongsToLanguageBot(history, undefined, bot)) {
				throw new Error('无法确认现有报告归机器人管理，未覆盖。');
			}
		}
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
	const previouslyScanned = new Set(stored?.scannedPageIds);
	const current = new Map<number, LanguageTagPage>();
	for (const titles of splitAndJoin([...rules.keys()], 50)) {
		for await (const response of paginate<{ query?: { pages?: LanguageTagPage[] } }>(api, {
			action: 'query',
			generator: 'transcludedin',
			titles,
			gtinamespace: languageTagNamespaces.join('|'),
			gtishow: '!redirect',
			gtilimit: 'max',
			prop: 'revisions',
			rvprop: 'timestamp',
			formatversion: 2,
		})) {
			const candidates = response.query?.pages;
			if (candidates === undefined ? !Object.hasOwn(response, 'batchcomplete') && !response.continue : !Array.isArray(candidates)) {
				throw new Error('候选查询响应异常，未更新报告。');
			}
			for (const page of candidates ?? []) {
				if (isLanguageTagNamespace(page.ns) && isValidLanguageTagPageId(page.pageid) && !page.missing) {
					const previous = current.get(page.pageid);
					if (!previous || (page.revisions?.[0]?.timestamp ?? '') > (previous.revisions?.[0]?.timestamp ?? '')) {
						current.set(page.pageid, page);
					}
				}
			}
		}
	}
	const selected = [...current.values()].filter((page) => needsLanguageTagScan(page, cutoff, previouslyScanned)).map(({ pageid }) => pageid);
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
			if (missing || redirect || !isLanguageTagNamespace(ns)) {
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
			const findings = findSuspiciousLanguageTags(content, rules, candidates, ns === 10);
			const page = { pageid, title, findings };
			pages.push(page);
			for (const candidate of candidates) {
				const entries = pending.get(candidate.text) ?? [];
				entries.push({ page, candidate });
				pending.set(candidate.text, entries);
			}
		}
	}
	if (processed.size < selected.length) {
		logger.warn('有候选页面无法读取，保留原报告、本地巡查数据与时间。');
		return;
	}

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
	let reportPageId = report.pageid;
	if (baseline?.content === text) {
		logger.info('报告内容未变化，跳过编辑。');
	} else {
		const result = await safePostWithToken<{ edit?: { pageid?: number } }>(api, 'csrf', {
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
		reportPageId = result.data?.edit?.pageid ?? reportPageId;
	}
	if (!isValidLanguageTagPageId(reportPageId)) {
		throw new Error('未取得报告页 ID，未推进巡查时间。');
	}
	await saveLanguageTagSnapshot(snapshot.file, findings, key, reportPageId, current.keys());
	await editTimeData(timeKey, start, undefined, undefined, true);
});
