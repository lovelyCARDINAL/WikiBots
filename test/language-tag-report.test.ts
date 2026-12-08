import assert from 'node:assert/strict';
import { test } from 'node:test';
import Parser from 'wikiparser-node';
import { buildLanguageTagReport, findSuspiciousLanguageTags, modelFinding, resolveLanguageTemplateRules, type LanguageTagModelCandidate } from '#moegirl/lib/language-tag-report.ts';

Parser.config = 'moegirl';

test('Japanese labels flag curated simplified characters even in text with kana', () => {
	const results = findSuspiciousLanguageTags('{{lj|まどかと小圆}} {{Lang-ja|1=车}} {{lang|2=书|1= JA-JP }}');
	assert.deepEqual(results.map(({ language, template, characters }) => [language, template, characters]), [
		['ja', 'Lj', '圆'], ['ja', 'Lang-ja', '车'], ['ja', 'Lang', '书'],
	]);
	assert.deepEqual(findSuspiciousLanguageTags('{{lj|国立国会図書館}} {{lj|東京都·新宿区}} {{ja|这}}'), []);
});

test('Only visible link labels are checked, with the target used for an unpiped link', () => {
	const results = findSuspiciousLanguageTags(
		'{{lj|[[小圆|まどか]] [[File:书.jpg|车]] <!--们--> <ref>书{{lj|开}}</ref> {{lang|zh-CN|书}} [[小圆]]}}',
	);
	assert.deepEqual(results.map(({ characters, snippet }) => [characters, snippet]), [ ['圆', 'まどか 小圆'] ]);
	assert.equal(findSuspiciousLanguageTags('{{lj|书|1=まどか}}').length, 0);
});

test('Korean, Vietnamese and Chinese use script evidence without rejecting their ordinary text', () => {
	const results = findSuspiciousLanguageTags('{{lang-ko|한국어・まどか}} {{lang|vi|Tiếng Việt 한국어}} {{lang|zh-Hant|神奇寶貝 ピカチュウ}}');
	assert.deepEqual(results.map(({ language, reason }) => [language, reason]), [
		['ko', '含日文假名'], ['vi', '含韩文字母'], ['zh', '书写系统与 Hant 不符'],
	]);
	assert.deepEqual(findSuspiciousLanguageTags('{{lang|vi|Tiếng Việt}} {{lang|ko|漢字・한국어}} {{lang|zh-CN|电脑}} {{lang|zh-Hans|汉语}} {{lang|en|日本語}}'), []);
});

test('Unqualified zh is reported independently of script mismatch, while explicit variants are not', () => {
	const results = findSuspiciousLanguageTags('{{lang| ZH |中文}} {{lang-zh|中文}} {{lang|zh}} {{lang|zh-CN|中文}} {{lang|zh-Hans|中文}}');
	assert.deepEqual(results.map(({ reason, snippet }) => [reason, snippet]), [
		['泛用 zh 标记，可能阻止字词转换', '中文'], ['泛用 zh 标记，可能阻止字词转换', '中文'],
	]);
});

test('Report renders snippets and labels as inert text', () => {
	const findings = findSuspiciousLanguageTags('{{lj|<nowiki>书</code>[[Category:伪分类]]__NOTOC__</nowiki>}}');
	assert.equal(findings.length, 1);
	const report = buildLanguageTagReport([{ pageid: 15, title: '测试|}}', findings }], 1);
	assert.match(report, /Special:Redirect\/page\/15\|测试&#124;&#125;&#125;/u);
	assert.match(report, /书&#60;&#47;code&#62;/u);
	assert.doesNotMatch(report, /\[\[Category:伪分类\]\]|__NOTOC__/u);
});

test('Ljr and Ljd inspect Japanese text and not an independent romanization argument', () => {
	const results = findSuspiciousLanguageTags('{{Ljr|小圆|Madoka}} {{Ljd|まどか\n小圆}} {{Ljr|まどか|书}}');
	assert.deepEqual(results.map(({ template, characters }) => [template, characters]), [ ['Ljr', '圆'], ['Ljd', '圆'] ]);
});

test('Template redirects inherit their target rule and parameters', () => {
	const rules = resolveLanguageTemplateRules([
		{ title: 'Template:Ljr', redirects: [{ title: 'Template:Japanese romanization' }] },
		{ title: 'Template:Lang-ko', redirects: [{ title: 'Template:Korean label' }] },
		{ title: 'Template:Lang', redirects: [{ title: 'Template:Language label' }] },
		{ title: 'Template:Lang-zh', missing: true },
	]);
	const results = findSuspiciousLanguageTags('{{Japanese romanization|小圆|车}} {{Korean label|まどか}} {{Language label|vi|한국어}} {{Lang-zh|中文}}', rules);
	assert.deepEqual(results.map(({ language, characters }) => [language, characters]), [
		['ja', '圆'], ['ko', 'ま、ど、か'], ['vi', '한、국、어'],
	]);
});

test('Ruby checks base and annotation with independent tags and Rubyh ignores the tooltip', () => {
	const results = findSuspiciousLanguageTags([
		'{{Ruby|书|まどか|ja|zh-TW}}',
		'{{Ruby|注|车|ja|}}',
		'{{Ruby|书|まどか||ja}}',
		'{{Rubyh|书|车|东（只是鼠标提示）|ja}}',
		'{{Ruby|电脑|diàn nǎo}}',
	].join('\n'));
	assert.deepEqual(results.map(({ part, language, characters }) => [part, language, characters]), [
		['正文', 'ja', '书'], ['注音', 'zh', 'ま、ど、か'],
		['注音', 'ja', '车'], ['正文', 'ja', '书'], ['注音', 'ja', '车'],
	]);
});

test('Rubya defaults to Japanese, checks both parts of each group, and leaves CSS and untagged text alone', () => {
	const results = findSuspiciousLanguageTags('{{Rubya|书_ほん_颜色:red|注、车、中文样式}} {{Rubya|lang=|书_shū}} {{Rubya|lang=zh|注_zhù}} {{Rubya|lang=zh-CN|车_chē}}');
	assert.deepEqual(results.map(({ part, language, characters }) => [part, language, characters]), [
		['第 1 组正文', 'ja', '书'], ['第 2 组注音', 'ja', '车'], ['第 1 组正文', 'zh', ''], ['第 1 组注音', 'zh', ''],
	]);
});

test('Explicit script subtags check letters rather than punctuation or region codes', () => {
	const results = findSuspiciousLanguageTags([
		'{{Lang|ja-Latn-JP|Hajimete・まどか}}', '{{Lang|ko-Hang-KR|한국어 漢字}}',
		'{{Lang|zh-Hans-CN|中文 ピカチュウ}}', '{{Lang|ja-Jpan|東京·まどか}}',
		'{{Lang|ko-Kore|漢字 한국어}}', '{{Lang|ja-Latn|Hajimeteの曲}}',
	].join(' '));
	assert.deepEqual(results.map(({ reason, characters }) => [reason, characters]), [
		['书写系统与 Latn 不符', 'ま、ど、か'], ['书写系统与 Hang 不符', '漢、字'],
		['书写系统与 Hans 不符', 'ピ、カ、チ、ュ、ウ'], ['书写系统与 Latn 不符', 'の、曲'],
	]);
});

test('Chinese phrases and pure-Han model candidates do not depend on one another', () => {
	const candidates: LanguageTagModelCandidate[] = [];
	const results = findSuspiciousLanguageTags(
		'{{lj|まどかと這是我的故事}} {{lj|国立国会図書館}} {{lj|事務所}} {{lj|今天天氣很好。}} {{lang|zh|今天天氣很好}}',
		undefined,
		candidates,
	);
	assert.deepEqual(results.map(({ reason, characters }) => [reason, characters]), [
		['疑似中文词组', '這是我的'], ['泛用 zh 标记，可能阻止字词转换', ''],
	]);
	assert.deepEqual(candidates.map(({ text }) => text), ['国立国会図書館', '今天天氣很好。']);
	assert.equal(modelFinding(candidates[1], 'zh-Hant').reason, '模型疑似中文（偏繁体）');
});

test('Chinese script tags report simplified and traditional mixtures, including regional suffixes', () => {
	const results = findSuspiciousLanguageTags([
		'{{Lang|ZH-hAnS-CN|这是一本書，學開車 書（かな）}}',
		'{{Lang|zh-Hant-TW|這是一本书，學开车。}}',
		'{{Ruby|这本書|zhè běn shū|zh-Hant|zh-Latn}}',
	].join(' '));
	assert.deepEqual(results.map(({ reason, characters, part }) => [reason, characters, part]), [
		['简体中文标记中有疑似繁体字', '書、學、開、車', undefined],
		['书写系统与 Hans 不符', 'か、な', undefined],
		['繁体中文标记中有疑似简体字', '书、开、车', undefined],
		['繁体中文标记中有疑似简体字', '这', '正文'],
	]);
	assert.deepEqual(findSuspiciousLanguageTags([
		'{{Lang|zh-Hans|我们买书看电影，皇后里面晒干云遮月山谷。}}',
		'{{Lang|zh-Hant|我們買書看電影，皇后里面晒干云遮月山谷。}}',
		'{{Lang|zh-CN|這是一本書}} {{Lang|zh-TW|这是一本书}} {{Lang|zh-Hani|这本書}}',
		'{{Lang|zh-Hans|[[這是書|这是书]]}}',
	].join(' ')), []);
});

test('Inline HTML preserves visible words, and templates are checked in transclusion mode', () => {
	const formatted = '{{Lj|1=<b>书</b><span title="这">圆</span><!--们--><ref>马</ref>}}';
	assert.deepEqual(findSuspiciousLanguageTags(formatted).map((finding) => finding.characters), ['书、圆']);
	const template = '<includeonly>{{Lj|书}}</includeonly><noinclude>{{Lj|圆}}</noinclude>';
	assert.deepEqual(findSuspiciousLanguageTags(template, undefined, undefined, true).map((finding) => finding.characters), ['书']);
});
