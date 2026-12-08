import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	getLanguageTagCutoff,
	languageTagRulesKey,
	mergeLanguageTagFindings,
	needsLanguageTagScan,
	parseLanguageTagSnapshot,
	saveLanguageTagSnapshot,
} from '#moegirl/lib/language-tag-incremental.ts';
import { buildLanguageTagReport, type Finding } from '#moegirl/lib/language-tag-report.ts';

const start = '2026-12-17T00:15:00Z';
const previous = '2026-12-01T00:15:00Z';
const rules = new Map([ ['Template:Lj', 'ja'] ]);
const key = languageTagRulesKey(rules);
const finding: Finding = { language: 'ja', template: 'Lj', reason: '疑似简体字', characters: '书', snippet: '书' };
const snapshot = parseLanguageTagSnapshot(JSON.stringify({ rulesKey: key, findings: { 1: [finding], 2: [finding], 3: [finding] } }));

test('Only a compatible GitHub snapshot and checkpoint permit an incremental scan', () => {
	assert.equal(getLanguageTagCutoff(undefined, start, key, key), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, undefined, key), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, key, languageTagRulesKey(new Map())), undefined);
	const cutoff = getLanguageTagCutoff(previous, start, key, key);
	assert.equal(cutoff, Date.parse(previous));
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '早期', revisions: [{ timestamp: '2026-11-30T23:59:00Z' }] }, cutoff), false);
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '同秒', revisions: [{ timestamp: previous }] }, cutoff), true);
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '无时间' }, cutoff), true);
});

test('Merge GitHub findings, removing fixed and departed pages without using wiki report text', () => {
	const merged = mergeLanguageTagFindings(snapshot, new Map([
		[1, { pageid: 1, title: '新标题' }],
		[2, { pageid: 2, title: '后来修好' }],
	]), [{ pageid: 2, title: '后来修好', findings: [] }]);
	const text = buildLanguageTagReport(merged, 2);
	assert.match(text, /Special:Redirect\/page\/1\|新标题.*疑似简体字/);
	assert.match(text, /当前有 2 个候选条目，其中 1 个/);
	assert.doesNotMatch(text, /后来修好|后来不再嵌入/);
});

test('Snapshot rejects invalid rows and unchanged findings do not need a GitHub write', async (t) => {
	assert.throws(() => parseLanguageTagSnapshot(JSON.stringify({ rulesKey: key, findings: { 1: ['bad'] } })), /无效/);
	const fetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('unexpected network write'); });
	const data = { rulesKey: key, findings: { 1: [finding] } };
	await saveLanguageTagSnapshot({ sha: 'source', content: `${JSON.stringify(data)}\n` }, [
		{ pageid: 1, title: '新标题', findings: [finding] },
	], key);
	assert.equal(fetch.mock.callCount(), 0);
});
