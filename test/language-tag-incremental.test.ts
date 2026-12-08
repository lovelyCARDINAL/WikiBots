import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	getLanguageTagCutoff,
	getRetainedLanguageTagRows,
	languageTagRulesKey,
	needsLanguageTagScan,
} from '#moegirl/lib/language-tag-incremental.ts';
import { buildLanguageTagReport } from '#moegirl/lib/language-tag-report.ts';

const start = '2026-12-17T00:15:00Z';
const previous = '2026-12-01T00:15:00Z';
const rules = new Map([ ['Template:Lj', 'ja'] ]);
const key = languageTagRulesKey(rules);
const oldEvidence = '日语（<code>Lj</code>）：疑似简体字：书';
const oldReport = buildLanguageTagReport([], 3, new Map([
	[1, { title: '旧标题', evidence: oldEvidence }],
	[2, { title: '后来修好', evidence: oldEvidence }],
	[3, { title: '后来不再嵌入', evidence: oldEvidence }],
]), key);

test('No checkpoint, missing report, changed rules or truncation cause a full scan', () => {
	assert.equal(getLanguageTagCutoff(undefined, start, oldReport, key), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, '', key), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, oldReport, languageTagRulesKey(new Map())), undefined);
	assert.equal(getLanguageTagCutoff(previous, start, `${oldReport }\n<!-- WikiBots: language-tag-truncated -->`, key), undefined);
	const cutoff = getLanguageTagCutoff(previous, start, oldReport, key);
	assert.equal(cutoff, Date.parse(previous));
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '早期', revisions: [{ timestamp: '2026-11-30T23:59:00Z' }] }, cutoff), false);
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '同秒', revisions: [{ timestamp: previous }] }, cutoff), true);
	assert.equal(needsLanguageTagScan({ pageid: 1, title: '无时间' }, cutoff), true);
});

test('Merge changed findings, removing fixed and departed pages but keeping unmodified evidence', () => {
	const retained = getRetainedLanguageTagRows(oldReport, new Map([
		[1, { pageid: 1, title: '新标题' }],
		[2, { pageid: 2, title: '后来修好' }],
	]));
	const result = buildLanguageTagReport([{ pageid: 2, title: '后来修好', findings: [] }], 2, retained, key);
	assert.match(result, /Special:Redirect\/page\/1\|新标题.*疑似简体字/);
	assert.match(result, /当前有 2 个候选条目，其中 1 个/);
	assert.doesNotMatch(result, /后来修好|后来不再嵌入/);
});
