import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { withReadablePage } from '#lib/api/pageReadProtection.ts';
import paginate from '#lib/api/paginate.ts';
import { fetchReadableRevisionPages, getRevisionContentBatchSize } from '#lib/api/readableRevisions.ts';
import { postWithTokenOrSkipProtected } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { editTimeData, getTimeData } from '#lib/runtime/lastTime.ts';
import logger from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import { classifyChineseCandidates } from './lib/language-tag-cjc.ts';
import { deleteObsoleteLanguageTagVolumes } from './lib/language-tag-cleanup.ts';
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
	languageTagReportTitle as reportTitle,
	languageTagTemplates,
	modelFinding,
	resolveLanguageTemplateRules,
	type LanguageTemplatePage,
	type LanguageTagModelCandidate,
	type LanguageTagReportPage,
} from './lib/language-tag-report.ts';

const timeKey = 'report-language-tags';
Parser.config = 'moegirl';

async function readReportTarget(api: MediaWikiApi, title: string, savedPageId?: number): Promise<LanguageTagPage> {
	const { data } = await api.post<{ query?: { pages?: LanguageTagPage[]; userinfo?: { name?: string } } }>({
		action: 'query',
		titles: title,
		prop: 'revisions',
		rvprop: 'ids|content|user',
		meta: 'userinfo',
		formatversion: 2,
	});
	const report = data?.query?.pages?.[0];
	const baseline = report?.revisions?.[0];
	if (!report || !report.missing && (!isValidLanguageTagPageId(report.pageid) || !baseline?.revid || typeof baseline.content !== 'string')) {
		throw new Error(`${title} 或其修订无法读取，未覆盖。`);
	}
	if (!report.missing) {
		// Accept reports published before the migration from the interface bot.
		const previousBot = config.moegirl.sites.zh.ibot.name.split('@')[0];
		const bots = [...new Set([data?.query?.userinfo?.name, previousBot].filter((name): name is string => Boolean(name)))];
		let confirmed = bots.some((bot) => reportBelongsToLanguageBot(report, savedPageId, bot));
		// A public marker alone does not prove ownership. Check an actual bot revision.
		for (const bot of bots) {
			if (confirmed) {
				break;
			}
			const history = (await api.post<{ query?: { pages?: LanguageTagPage[] } }>({
				action: 'query',
				pageids: String(report.pageid),
				prop: 'revisions',
				rvuser: bot,
				rvlimit: 1,
				rvprop: 'user|content',
				formatversion: 2,
			})).data?.query?.pages?.[0];
			confirmed = Boolean(history && history.pageid === report.pageid && reportBelongsToLanguageBot(history, undefined, bot));
		}
		if (!confirmed) {
			throw new Error(`无法确认 ${title} 归机器人管理，未覆盖。`);
		}
	}
	return report;
}

async function writeReportPage(api: MediaWikiApi, title: string, text: string, report: LanguageTagPage): Promise<boolean> {
	const baseline = report.revisions?.[0];
	if (baseline?.content === text) {
		logger.info(`${title} 内容未变化，跳过编辑。`);
		return true;
	}

	const result = await postWithTokenOrSkipProtected(api, 'csrf', {
		action: 'edit',
		title,
		...report.missing ? { createonly: true } : { baserevid: baseline?.revid, nocreate: true },
		text,
		summary: '更新疑似错误语言标记报告',
		bot: true,
		notminor: true,
		tags: 'Bot',
		watchlist: 'nochange',
	});
	return result !== undefined;
}

async function publishReport(api: MediaWikiApi, { index, volumes }: ReturnType<typeof buildLanguageTagReport>, savedPageId?: number): Promise<boolean> {
	// Check ownership before creating or replacing any page. Only the index may use a saved page ID.
	const root = await readReportTarget(api, reportTitle, savedPageId);
	const targets = await mapLimit(volumes, 3, ({ title }) => readReportTarget(api, title));
	let complete = true;
	for (const [i, { title, text }] of volumes.entries()) {
		if (!await writeReportPage(api, title, text, targets[i])) {
			complete = false;
		}
	}
	// Do not publish links to incomplete or missing volumes, or delete pages an older index still links to.
	if (!complete || !await writeReportPage(api, reportTitle, index, root)) {
		return false;
	}
	await deleteObsoleteLanguageTagVolumes(api, new Set(volumes.map(({ title }) => title)));
	return true;
}

await runTask('Report/languageTags', async () => {
	const api = await createAndLogin('zh', 'abot');
	const [timeRead, snapshotRead] = await Promise.allSettled([
		getTimeData(undefined, undefined, true, true),
		readLanguageTagSnapshot(),
	]);
	const snapshot = snapshotRead.status === 'fulfilled' ? snapshotRead.value : undefined;
	if (timeRead.status === 'rejected' || snapshotRead.status === 'rejected') {
		logger.warn('无法读取 GitHub 巡查状态，改为全量检查；不影响站内报告。');
	}
	let start: string | undefined;
	const templates: LanguageTemplatePage[] = [];
	for await (const { query, curtimestamp } of paginate<{ curtimestamp?: string; query?: { pages?: LanguageTemplatePage[] } }>(api, {
		action: 'query',
		titles: languageTagTemplates,
		prop: 'redirects',
		rdnamespace: '10',
		rdlimit: 'max',
		curtimestamp: true,
		formatversion: 2,
	})) {
		start ??= curtimestamp;
		templates.push(...query?.pages ?? []);
	}
	if (!start || !Number.isFinite(Date.parse(start))) {
		throw new Error('未取得萌百服务器时间，停止生成报告。');
	}
	const scanStart = start;
	const rules = resolveLanguageTemplateRules(templates);
	if (!rules.size) {
		throw new Error('未读取到任何语言模板，停止生成报告。');
	}
	logger.info(`从站内确认 ${rules.size} 个语言模板及重定向。`);
	const key = languageTagRulesKey(rules);
	const stored = snapshot?.data?.rulesKey === key ? snapshot.data : undefined;
	const cutoff = getLanguageTagCutoff(timeRead.status === 'fulfilled' ? timeRead.value[timeKey] : undefined, scanStart, stored?.rulesKey, key);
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
	const restricted = new Set<number>();
	const pending = new Map<string, Array<{ page: LanguageTagReportPage; candidate: LanguageTagModelCandidate }>>();
	const batchSize = await getRevisionContentBatchSize(api, selected.length);
	for (const pageids of splitAndJoin(selected, batchSize)) {
		const revisions = await fetchReadableRevisionPages<LanguageTagPage>(api, {
			action: 'query',
			pageids,
			prop: 'revisions',
			rvprop: 'content',
			formatversion: 2,
		}, undefined, (pageid) => restricted.add(pageid));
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
	if (selected.some((pageid) => !processed.has(pageid) && !restricted.has(pageid))) {
		markTaskIncomplete('发布语言标记报告及保存巡查状态', '有候选页面因不明原因无法读取，保留原报告、巡查数据与时间。');
		return;
	}

	if (restricted.size) {
		logger.warn(`跳过 ${restricted.size} 个访问受限的候选页面，其余结果照常发布。`);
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
	const findings = mergeLanguageTagFindings(stored, current, pages, restricted);
	const [wikiWrite, githubWrite] = await Promise.allSettled([
		withReadablePage(reportTitle, () => {
			const report = buildLanguageTagReport(findings);
			logger.info(`报告包含 ${findings.length} 个条目，分为 ${report.volumes.length} 页。`);
			return publishReport(api, report, snapshot?.data?.reportPageId);
		}),
		(async () => {
			if (!snapshot) {
				throw new Error('无法读取 GitHub 巡查快照，未覆盖快照或推进时间。');
			}
			// Leave restricted pages eligible for scanning even if their revision does not change.
			await saveLanguageTagSnapshot(snapshot.file, findings, key, current.keys(), restricted);
			logger.info('GitHub 巡查快照已保存或无需更新。');
			await editTimeData(timeKey, scanStart, undefined, undefined, true, true);
		})(),
	]);
	if (wikiWrite.status === 'fulfilled' && !wikiWrite.value) {
		markTaskIncomplete('发布站内语言标记报告', '报告页或分卷受保护或访问受限；不影响 GitHub 巡查数据写入。');
	}
	const errors = [];
	for (const [destination, result] of [ ['萌娘百科报告', wikiWrite], ['GitHub 巡查数据', githubWrite] ] as const) {
		if (result.status === 'rejected') {
			errors.push(`${destination}：${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
		}
	}
	if (errors.length) {
		throw new Error(errors.join('；'));
	}
});
