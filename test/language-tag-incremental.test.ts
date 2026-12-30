import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	getLanguageTagCutoff,
	isLanguageTagNamespace,
	languageTagRulesKey,
	mergeLanguageTagFindings,
	needsLanguageTagScan,
	parseLanguageTagSnapshot,
	readLanguageTagSnapshot,
	reportBelongsToLanguageBot,
	saveLanguageTagSnapshot,
} from '#moegirl/lib/language-tag-incremental.ts';
import { buildLanguageTagReport, languageTagReportMarker, type Finding } from '#moegirl/lib/language-tag-report.ts';

const start = '2026-12-17T00:15:00Z';
const previous = '2026-12-01T00:15:00Z';
const rules = new Map([ ['Template:Lj', 'ja'] ]);
const key = languageTagRulesKey(rules);
const finding: Finding = { language: 'ja', template: 'Lj', reason: '疑似简体字', characters: '书', snippet: '书' };
const snapshot = parseLanguageTagSnapshot(JSON.stringify({ rulesKey: key, reportPageId: 95, scannedPageIds: [1], findings: { 1: [finding], 2: [finding], 3: [finding] } }));

test('Snapshot validates metadata, page IDs and individual findings independently', () => {
	const valid = { rulesKey: key, scannedAt: start, reportPageId: 95, scannedPageIds: [1], findings: { 1: [{ ...finding, code: 'ja', part: 'text' }] } };
	assert.deepEqual(parseLanguageTagSnapshot(JSON.stringify(valid)), valid);
	for (const invalid of [
		null,
		[],
		{ ...valid, rulesKey: 1 },
		{ ...valid, scannedAt: null },
		{ ...valid, reportPageId: -1 },
		{ ...valid, scannedPageIds: [0] },
		{ ...valid, findings: [] },
		{ ...valid, findings: { '01': [finding] } },
		{ ...valid, findings: { 9007199254740992: [finding] } },
		{ ...valid, findings: { 1: [{ ...finding, language: 'invalid' }] } },
		{ ...valid, findings: { 1: [{ ...finding, part: null }] } },
		{ ...valid, findings: { 1: [{ ...finding, reason: 1 }] } },
	]) {
		assert.throws(() => parseLanguageTagSnapshot(JSON.stringify(invalid)), /无效/);
	}
});

test('Only a compatible GitHub snapshot and checkpoint permit an incremental scan', () => {
	assert.equal(getLanguageTagCutoff(undefined, start, key, key), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, undefined, key), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, key, languageTagRulesKey(new Map())), undefined);
	const cutoff = getLanguageTagCutoff(previous, start, key, key);
	assert.equal(cutoff, Date.parse(previous));
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '早期', revisions: [{ timestamp: '2026-11-30T23:59:00Z' }] }, cutoff, new Set([1])), false);
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '同秒', revisions: [{ timestamp: previous }] }, cutoff, new Set([1])), true);
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '无时间' }, cutoff, new Set([1])), true);
});

test('Merge GitHub findings, removing fixed and departed pages without using wiki report text', () => {
	const merged = mergeLanguageTagFindings(snapshot, new Map([
		[1, { pageid: 1, title: '新标题' }],
		[2, { pageid: 2, title: '后来修好' }],
	]), [{ pageid: 2, title: '后来修好', findings: [] }]);
	const { index, volumes: [{ text }] } = buildLanguageTagReport(merged, start);
	assert.match(text, /\[\[新标题\]\].*疑似简体字/);
	assert.match(index, /共 1 个条目/);
	assert.doesNotMatch(text, /后来修好|后来不再嵌入/);
});

test('Snapshot rejects invalid rows and timestamps, and an identical snapshot verifies the remote SHA', async (t) => {
	assert.throws(() => parseLanguageTagSnapshot(JSON.stringify({ rulesKey: key, reportPageId: 95, scannedPageIds: [1], findings: { 1: ['bad'] } })), /无效/);
	let remoteSha = 'source';
	const fetch = t.mock.method(globalThis, 'fetch', (url: string, options: { method?: string }) => {
		assert.equal(options.method, 'GET');
		assert.ok(url.endsWith('/contents/data/moegirl/language-tags.json'));
		return Response.json({ type: 'file', sha: remoteSha });
	});
	const data = { rulesKey: key, scannedAt: start, scannedPageIds: [1], findings: { 1: [finding] } };
	assert.throws(() => parseLanguageTagSnapshot(JSON.stringify({ ...data, scannedAt: 'invalid' })), /无效/);
	const file = { sha: 'source', content: `${JSON.stringify(data)}\n` };
	const pages = [{ pageid: 1, title: '新标题', findings: [finding] }];
	const input = { pages, rulesKey: key, scannedAt: start, scannedPageIds: [1] };
	await saveLanguageTagSnapshot(file, input);
	assert.equal(fetch.mock.callCount(), 1);
	remoteSha = 'newer';
	await assert.rejects(saveLanguageTagSnapshot(file, input), /已更新/);
});

test('First eligibility outside the previous page IDs ignores an older revision timestamp', () => {
	const formerlyOutside = { pageid: 72, title: 'Draft:例', revisions: [{ timestamp: '2026-11-30T00:00:00Z' }] };
	const cutoff = Date.parse(previous);
	assert.equal(needsLanguageTagScan(formerlyOutside, cutoff, new Set([1])), true);
	assert.equal(needsLanguageTagScan(formerlyOutside, cutoff, new Set([72])), false);
	assert.deepEqual([0, 10, 12, 114, 115, 116, 118, 119].filter(isLanguageTagNamespace), [0, 10, 114, 116, 118]);
});

test('A marker added by a human is not proof, but trusted page ID survives a human edit', () => {
	const report = { pageid: 95, title: '报告', revisions: [{ user: 'Human', content: languageTagReportMarker }] };
	assert.equal(reportBelongsToLanguageBot(report, undefined, 'Bot'), false);
	assert.equal(reportBelongsToLanguageBot(report, 94, 'Bot'), false);
	assert.equal(reportBelongsToLanguageBot(report, 95, 'Bot'), true);
	report.revisions[0].user = 'Bot';
	assert.equal(reportBelongsToLanguageBot(report, undefined, 'Bot'), true);
});

test('A malformed cache triggers a full scan while keeping its SHA for replacement', async () => {
	const result = await readLanguageTagSnapshot((name) => {
		assert.equal(name, 'moegirl/language-tags.json');
		return Promise.resolve(Buffer.from('{ bad JSON'));
	});
	assert.equal(result.file?.sha, 'dface9f0aa440b1508d4d978756deb495b7c3618');
	assert.equal(result.data, undefined);
});

test('Restricted pages are omitted from the published findings and written snapshot, and can be scanned later', async (t) => {
	const page = { pageid: 1, title: '受限页', revisions: [{ timestamp: previous }] };
	const readable = { pageid: 2, title: '可读页', revisions: [{ timestamp: previous }] };
	const current = new Map([ [1, page], [2, readable] ]);
	const restricted = new Set([1]);
	const findings = mergeLanguageTagFindings(snapshot, current, [], restricted);
	assert.deepEqual(findings.map(({ pageid }) => pageid), [2]);
	const rendered = buildLanguageTagReport(findings, start).volumes.map(({ text }) => text).join('');
	assert.doesNotMatch(rendered, /受限页/u);
	assert.match(rendered, /\[\[可读页\]\]/u);
	const fetch = t.mock.method(globalThis, 'fetch', (_url: string, options: { method?: string; body?: unknown }) => {
		assert.equal(options.method, 'PUT');
		return Response.json({ content: { sha: 'stored' } });
	});
	await saveLanguageTagSnapshot(undefined, {
		pages: findings,
		rulesKey: key,
		scannedAt: start,
		scannedPageIds: current.keys(),
		restricted,
	});
	assert.equal(fetch.mock.callCount(), 1);
	const [, options] = fetch.mock.calls[0].arguments;
	assert(options);
	const { content } = JSON.parse(String(options.body)) as { content: string };
	const written = parseLanguageTagSnapshot(Buffer.from(content, 'base64').toString());
	assert.equal(written.scannedAt, start);
	assert.deepEqual(written.scannedPageIds, [2]);
	assert.deepEqual(Object.keys(written.findings), ['2']);
	const scanned = new Set(written.scannedPageIds);
	assert.equal(needsLanguageTagScan(page, Date.parse(start), scanned), true);
	assert.equal(needsLanguageTagScan(readable, Date.parse(start), scanned), false);
});
