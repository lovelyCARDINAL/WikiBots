import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import Parser from 'wikiparser-node';
import { buildLanguageTagReport, findSuspiciousLanguageTags, languageTagReportVolumeLimit, languageTagRules, modelFinding, type Finding, type LanguageTagModelCandidate } from '#moegirl/lib/language-tag-report.ts';

const scanStart = '2026-12-08T16:20:00Z';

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

test('Language templates are checked in unpiped links but not hidden targets', () => {
	const results = findSuspiciousLanguageTags([
		'{{lj|[[{{ruby|书|しょ}}]]}}',
		'[[{{ruby|车|くるま|ja}}]]',
		'{{lj|[[{{ruby|门|もん}}|別名]]}}',
		'[[{{ruby|马|うま|ja}}|]]',
	].join(' '));
	assert.deepEqual(results.map(({ template, part, characters }) => [template, part, characters]), [
		['Ruby', '正文', '书'], ['Ruby', '正文', '车'],
	]);
});

test('Korean, Vietnamese and Chinese use script evidence without rejecting their ordinary text', () => {
	const results = findSuspiciousLanguageTags('{{lang-ko|한국어・まどか}} {{lang|vi|Tiếng Việt 한국어}} {{lang|zh-Hant|神奇寶貝 ピカチュウ}}');
	assert.deepEqual(results.map(({ language, reason }) => [language, reason]), [
		['ko', '含日文假名'], ['vi', '含韩文字母'], ['zh', '书写系统与 Hant 不符'],
	]);
	assert.deepEqual(findSuspiciousLanguageTags('{{lang|vi|Tiếng Việt}} {{lang|ko|漢字・한국어}} {{lang|zh-CN|电脑}} {{lang|zh-Hans|汉语}} {{lang|fr|日本語}}'), []);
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
	const { volumes: [{ text: report }] } = buildLanguageTagReport([{ pageid: 15, title: '测试|}}', findings }], scanStart);
	assert.match(report, /\| 测试&#124;&#125;&#125; \|\|/u);
	assert.match(report, /书&#60;&#47;code&#62;/u);
	assert.doesNotMatch(report, /\[\[Category:伪分类\]\]|__NOTOC__/u);
});

test('Report links directly to the original title', () => {
	const findings = findSuspiciousLanguageTags('{{Lang|ja|书}}');
	const { volumes: [{ text }] } = buildLanguageTagReport([
		{ pageid: 344780, title: '东京放课后召唤师:沃洛斯', findings },
		{ pageid: 344781, title: 'Category:测试', findings },
		{ pageid: 344782, title: 'File:测试.png', findings },
	], scanStart);
	assert.ok(text.includes('[[东京放课后召唤师:沃洛斯]]'));
	assert.ok(text.includes('[[:Category:测试]]'));
	assert.ok(text.includes('[[:File:测试.png]]'));
	assert.doesNotMatch(text, /Special:Redirect/u);
});

test('Report links to slash-prefixed titles without resolving them as subpages', () => {
	const findings = findSuspiciousLanguageTags('{{Lang|ja|书}}');
	const { volumes: [{ text }] } = buildLanguageTagReport([{ pageid: 1, title: '/dev/null', findings }], scanStart);
	assert.ok(text.includes('[[:/dev/null]]'));
});

test('Ljr and Ljd inspect Japanese text and not an independent romanization argument', () => {
	const results = findSuspiciousLanguageTags('{{Ljr|小圆|Madoka}} {{Ljd|まどか\n小圆}} {{Ljr|まどか|书}}');
	assert.deepEqual(results.map(({ template, characters }) => [template, characters]), [ ['Ljr', '圆'], ['Ljd', '圆'] ]);
});

test('Configured template redirects inherit their target rule and parameters', () => {
	assert.equal(languageTagRules.get('Template:Furigana'), languageTagRules.get('Template:Ruby'));
	assert.equal(languageTagRules.get('Template:PT'), languageTagRules.get('Template:Photrans'));
	const results = findSuspiciousLanguageTags('{{Furigana|书|しょ|ja}} {{pT|车|くるま|ja}} {{pt|门|もん|ja}} {{Other|书|しょ|ja}}');
	assert.deepEqual(results.map(({ template, part, characters }) => [template, part, characters]), [
		['Furigana', '正文', '书'], ['PT', '正文', '车'],
	]);
});

test('Photrans uses explicit tags, while all three annotation templates can inherit an outer tag', () => {
	const results = findSuspiciousLanguageTags([
		'{{Photrans|书|车|ja|zh-Hans}}',
		'{{lj|{{PT|书|しょ}} {{Photrans2|车|くるま|fr|fr}} {{Photransa|书_しょ_车|东_ひがし|马、え|on=书}}}}',
		'{{Photrans2|书|车|ja}} {{Photransa|书_车|lang=ja}} {{Photrans|书|车}}',
		'{{lj|{{Photrans2|学|}}}}',
	].join('\n'));
	assert.deepEqual(results.map(({ template, language, part, characters }) => [template, language, part, characters]), [
		['Photrans', 'ja', '正文', '书'], ['PT', 'ja', '正文', '书'], ['Photrans2', 'ja', '正文', '车'],
		['Photransa', 'ja', '第 1 组正文', '书'], ['Photransa', 'ja', '第 2 组正文', '东'], ['Photransa', 'ja', '第 3 组正文', '马'],
	]);
});

test('Rubya and Photransa stop at gaps and blanks like the live Lua templates', () => {
	const results = findSuspiciousLanguageTags([
		'{{Rubya|书_しょ||车_くるま}}',
		'{{Rubya|书_しょ|3=门_もん}}',
		'{{lj|{{Photransa|书_しょ||车_くるま}}}}',
		'{{lj|{{Photransa|书_しょ|3=车_くるま}}}}',
	].join(' '));
	assert.deepEqual(results.map(({ template, part, characters }) => [template, part, characters]), [
		['Rubya', '第 1 组正文', '书'], ['Rubya', '第 1 组正文', '书'],
		['Photransa', '第 1 组正文', '书'], ['Photransa', '第 1 组正文', '书'],
	]);
});

test('Ruby checks base and annotation with independent tags and Rubyh ignores the tooltip', () => {
	const results = findSuspiciousLanguageTags([
		'{{Ruby|书|まどか|ja|zh-TW}}',
		'{{Ruby|注|车|ja}}',
		'{{Ruby|书|まどか||ja}}',
		'{{Rubyh|书|车|东（只是鼠标提示）|ja}}',
		'{{Ruby|电脑|diàn nǎo}}',
	].join('\n'));
	assert.deepEqual(results.map(({ part, language, characters }) => [part, language, characters]), [
		['正文', 'ja', '书'], ['注音', 'zh', 'ま、ど、か'],
		['注音', 'ja', '车'], ['正文', 'ja', '书'], ['注音', 'ja', '车'],
	]);
});

test('Only an omitted Ruby reading language inherits the base language', () => {
	const hits = findSuspiciousLanguageTags([
		'{{Ruby|注|车|ja}}',
		'{{Ruby|注|车|ja|}}',
		'{{Ruby|注|车|ja|   }}',
		'{{Ruby|注|车|ja|4=}}',
		'{{Furigana|注|车|ja|}}',
		'{{Ruby|书|车|ja|}}',
		'{{Lang|en|{{Ruby|本|车|ja|}}}}',
		'{{Lang|en|{{Ruby|本|车|ja}}}}',
		'{{Ruby|注|かな|ja|ko}}',
	].join('\n'));
	assert.deepEqual(hits.map(({ template, part, language, characters }) => [template, part, language, characters]), [
		['Ruby', '注音', 'ja', '车'],
		['Ruby', '正文', 'ja', '书'],
		['Ruby', '注音', 'en', '车'],
		['Ruby', '注音', 'ja', '车'],
		['Ruby', '注音', 'ko', 'か、な'],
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

test('CJK tags allow Latin and Greek lettering but still catch incompatible scripts', () => {
	assert.deepEqual(findSuspiciousLanguageTags([
		'{{Lang|ja-Jpan|Adoの新曲 feat. YOASOBI}}',
		'{{Lang|ja-Kana|ガンダム GQuuuuuuX}}',
		'{{Lang|ko-Hang|BTS의 노래}}',
		"{{Lang|zh-Hant|今後的μ's！？ ASUS}}",
		"{{Lang|ja-Jpan|これからのμ's！？}}",
		'{{Lang|zh-Hans|今后的α版}} {{Lang|ko-Hang|Δ와 서울}}',
	].join(' ')), []);
	const hits = findSuspiciousLanguageTags('{{Lang|ja-Jpan|NASA 书}} {{Lang|ja-Latn|NASA の}} {{Lang|zh-Hant|μ车}}');
	assert.deepEqual(hits.map(({ code, characters }) => [code, characters]), [ ['ja-Jpan', '书'], ['ja-Latn', 'の'], ['zh-Hant', '车'] ]);
});

test('Chinese tags allow Bopomofo without suppressing other language findings', () => {
	for (const code of ['zh-Hans', 'zh-Hant', 'zh-Hant-TW', 'zh-TW', 'zh-Latn', 'zh-Bopo']) {
		assert.deepEqual(findSuspiciousLanguageTags(`{{Lang|${code}|ㄋㄧˇ ㄏㄠˇ}}`), [], code);
	}
	const hits = findSuspiciousLanguageTags([
		'{{Lang|zh|好ㄅ}}', '{{Lang|zh-Hant|车ㄅ}}', '{{Lang|zh-Hans|車ㄅ}}', '{{Lang|ja-Jpan|ㄅ}}',
	].join(' '));
	assert.deepEqual(hits.map(({ code, reason, characters }) => [code, reason, characters]), [
		['zh', '泛用 zh 标记，可能阻止字词转换', ''],
		['zh-Hant', '繁体中文标记中有疑似简体字', '车'],
		['zh-Hans', '简体中文标记中有疑似繁体字', '車'],
		['ja-Jpan', '书写系统与 Jpan 不符', 'ㄅ'],
	]);
});

test('English tags report Han, kana or Hangul without guessing the language of Han text', () => {
	const hits = findSuspiciousLanguageTags('{{Lang|en-US|New Edition 中文}} {{Lang|en|A かな}} {{Lang|en|B 서울}} {{Lang|en|[[中文|English text]]}}');
	assert.deepEqual(hits.map(({ language, code, reason }) => [language, code, reason]), [
		['en', 'en-US', '英语标记中含汉字，可能阻止字词转换'],
		['en', 'en', '含日文假名'],
		['en', 'en', '含韩文字母'],
	]);
	const { volumes: [{ text }] } = buildLanguageTagReport([{ pageid: 2, title: 'English', findings: hits }], scanStart);
	assert.match(text, /英语（<code>Lang&#124;en-US<\/code>）/u);
	const model: LanguageTagModelCandidate[] = [];
	findSuspiciousLanguageTags('{{Lang|ja-JP|今天天氣很好}}', undefined, model);
	assert.equal(modelFinding(model[0], 'zh-Hant').code, 'ja-JP');
});

test('The index links all volumes and every distinct finding remains visible', () => {
	const findings: Finding[] = Array.from({ length: 9 }, (_, i) => ({
		language: 'ja', template: 'Lang', code: 'ja', reason: '疑似简体字', characters: '书', snippet: `命中编号 ${i}`,
	}));
	const report = buildLanguageTagReport(Array.from({ length: 2_001 }, (_, i) => ({
		pageid: 2_001 - i, title: `页面 ${2_001 - i}`, findings: i ? findings.slice(0, 1) : findings,
	})), scanStart);
	assert.equal(report.volumes.length, 3);
	assert.match(report.index, /共 2001 个条目/u);
	assert.match(report.index, /巡查开始时间：2026-12-09 00:20 \(CST\)/u);
	assert.deepEqual(report.volumes.map(({ title }) => title.split('/').at(-1)), ['日语1', '日语2', '日语3']);
	assert.match(report.index, /\{\| class="wikitable sortable"\n! 语言 !! 涉及条目数 !! 分卷数 !! 明细子页面/u);
	const indexLinks = report.volumes.map(({ title }, i) => `[[${title}|${i + 1}]]`).join(' · ');
	assert.ok(report.index.includes(`| 日语 || 2001 || 3 || ${indexLinks}`));
	assert.match(report.volumes[0].text, /第 1\/3 卷.*在原条目中修正。\n\* \[\[[^\n]+\|报告索引\]\] ｜ \[\[[^\n]+\/日语2\|下一卷 →\]\]/u);
	assert.doesNotMatch(report.volumes[0].text, /上一卷/u);
	assert.match(report.volumes[1].text, /第 2\/3 卷[^\n]*\n\* \[\[[^\n]+\/日语1\|← 上一卷\]\] ｜ \[\[[^\n]+\|报告索引\]\] ｜ \[\[[^\n]+\/日语3\|下一卷 →\]\]/u);
	assert.match(report.volumes[2].text, /第 3\/3 卷[^\n]*\n\* \[\[[^\n]+\/日语2\|← 上一卷\]\] ｜ \[\[[^\n]+\|报告索引\]\]/u);
	assert.doesNotMatch(report.volumes[2].text, /下一卷/u);
	assert.doesNotMatch(report.index, /CJClassifier|候选|未纳入/u);
	assert.doesNotMatch(report.volumes[0].text, /未列出/u);
	assert.match(report.volumes[2].text, /日语（<code>Lang&#124;ja<\/code>）/u);
	for (let i = 0; i < 9; i++) {
		assert.match(report.volumes[2].text, new RegExp(`命中编号 ${i}<`, 'u'));
	}
	const rows = report.volumes.flatMap(({ text }) => [...text.matchAll(/\[\[页面 (\d+)\]\]/gu)].map(([, id]) => Number(id)));
	assert.deepEqual(rows, Array.from({ length: 2_001 }, (_, i) => i + 1));
	for (const volume of report.volumes) {
		assert.ok(Buffer.byteLength(volume.text) <= languageTagReportVolumeLimit);
	}
});

test('Very large entries are split between adjacent report pages without dropping findings', () => {
	const findings: Finding[] = Array.from({ length: 2_000 }, (_, i) => ({
		language: 'ja', template: 'Lang', code: 'ja', reason: '疑似简体字', characters: '书', snippet: `${'文'.repeat(79)}编号${i}`,
	}));
	const { volumes } = buildLanguageTagReport([{ pageid: 1, title: '大条目', findings }], scanStart);
	assert.ok(volumes.length > 1);
	for (const { text } of volumes) {
		assert.ok(Buffer.byteLength(text) <= languageTagReportVolumeLimit);
		assert.match(text, /\[\[大条目\]\]/u);
	}
	const all = volumes.map(({ text }) => text).join('\n');
	assert.deepEqual([...all.matchAll(/编号(\d+)<\/code>/gu)].map(([, id]) => Number(id)), Array.from({ length: 2_000 }, (_, i) => i));
	const empty = buildLanguageTagReport([], scanStart);
	assert.deepEqual(empty.volumes, []);
	assert.match(empty.index, /未发现疑似问题/u);
	assert.doesNotMatch(empty.index, /wikitable/u);
});

test('Mixed-language pages appear in the relevant groups without inflating the overall count', () => {
	const { index, volumes } = buildLanguageTagReport([{
		pageid: 10,
		title: '多语条目',
		findings: findSuspiciousLanguageTags('{{Lang|ja|书}} {{Lang|ko|かな}} {{Lang|en|中文}}'),
	}], scanStart);
	assert.match(index, /共 1 个条目/u);
	assert.deepEqual(volumes.map(({ title }) => title.split('/').at(-1)), ['日语1', '韩语1', '英语1']);
	for (const name of ['日语', '韩语', '英语']) {
		const volume = volumes.find(({ title }) => title.endsWith(`/${name}1`));
		assert.ok(volume);
		assert.ok(index.includes(`| ${name} || 1 || 1 || [[萌娘百科:疑似错误语言标记报告/${name}1|${name}]]`));
		assert.match(volume.text, /第 1\/1 卷/u);
		assert.doesNotMatch(volume.text, /上一卷|下一卷/u);
		assert.match(volume.text, /\[\[多语条目\]\]/u);
		assert.match(volume.text, new RegExp(`${name}（<code>Lang&#124;[^<]+</code>`, 'u'));
		for (const other of ['日语', '韩语', '英语'].filter((label) => label !== name)) {
			assert.doesNotMatch(volume.text, new RegExp(`${other}（<code>Lang&#124;[^<]+</code>`, 'u'));
		}
	}
});

test('Oversized language parameters do not turn into oversized report findings', () => {
	const invalidTag = `en${'-abcde'.repeat(250)}`;
	const structure = `{{Lang|${invalidTag}|中文}} {{Lang|en-US|日本語}}`;
	const findings = findSuspiciousLanguageTags(structure);
	assert.deepEqual(findings.map(({ code }) => code), ['en-US']);
	assert.match(buildLanguageTagReport([{ pageid: 1, title: 'Example', findings }], scanStart).volumes[0].text, /&#124;en-US/u);
});

test('Nested ruby text inherits the outer language unless the template emits a language', () => {
	assert.deepEqual(findSuspiciousLanguageTags('{{lj|{{ruby|朴|パク}} {{ruby|性厚|ソンフ}}}}'), []);
	const hits = findSuspiciousLanguageTags('{{lj|{{ruby|书|しょ}}}}{{lang|ko|{{rubya|书_かな}}}}{{lang|en|{{rubyh|文|かな|한국어}}}}');
	assert.deepEqual(hits.map(({ template, part, language, characters }) => [template, part, language, characters]), [
		['Ruby', '正文', 'ja', '书'],
		['Rubya', '第 1 组正文', 'ja', '书'],
		['Rubyh', '正文', 'en', '文'],
		['Rubyh', '注音', 'en', 'か、な'],
	]);
});

test('Explicit ruby languages override the outer language independently', () => {
	const hits = findSuspiciousLanguageTags([
		'{{lj|{{ruby|书|かな||ko}}}}',
		'{{lj|{{ruby|书|かな|fr}}}}',
		'{{lj|{{ruby|书|圆||fr}}}}',
		'{{lj|{{rubya|lang=|书_圆}}}}',
		'{{lj|{{rubyh|书|圆|提示|ja}}}}',
	].join(' '));
	assert.deepEqual(hits.map(({ template, part, language, characters }) => [template, part, language, characters]), [
		['Ruby', '正文', 'ja', '书'], ['Ruby', '注音', 'ko', 'か、な'],
		['Ruby', '正文', 'ja', '书'],
		['Rubya', '第 1 组正文', 'ja', '书'], ['Rubya', '第 1 组注音', 'ja', '圆'],
		['Rubyh', '正文', 'ja', '书'], ['Rubyh', '注音', 'ja', '圆'],
	]);
});

test('Ruby inheritance follows only displayed language-bearing arguments', () => {
	const hits = findSuspiciousLanguageTags([
		'{{lj|{{ruby|{{ruby|书|しょ}}|読み|ja}}}}',
		'{{lj|{{ruby|本|読み|ja|5={{ruby|车|马|ja}}}}}}',
		'{{lj|{{rubyh|本|読み|{{ruby|门|圆|ja}}}}}}',
		'{{lj|{{rubya|本_ほん_{{ruby|电|开|ja}}}}}}',
		'{{ljr|本|{{ruby|乐|龙|ja}}}}',
		'{{ljr|本|{{Unknown|{{ruby|书|しょ|ja}}}}}}',
		'{{lj|[[{{ruby|动|书|ja}}|{{ruby|圆|まる}}]]}}',
		'{{lj|{{Unknown|{{ruby|电|よみ}}}}}}',
		'{{lj|{{#if:1|{{ruby|动|よみ}}}}}}',
		'{{lj|<ref>{{ruby|马|よみ|ja}}</ref><b>{{ruby|车|よみ}}</b>}}',
		'{{lj|{{lang|fr|{{ruby|车|しょ}}}}}}',
		'{{lj|{{ruby|马|よみ}}|1=本}}',
	].join(' '));
	assert.deepEqual(hits.map(({ template, part, characters }) => [template, part, characters]), [
		['Ruby', '正文', '书'], ['Ruby', '正文', '圆'], ['Ruby', '正文', '车'],
	]);
	const source = '<noinclude>{{Lj|{{Ruby|书|よみ}}}}</noinclude><includeonly>{{Lj|{{Ruby|车|よみ}}}}</includeonly>';
	assert.deepEqual(findSuspiciousLanguageTags(source, undefined, undefined, true).map(({ characters }) => characters), ['车']);
});

test('Mixed multi-part templates preserve parent-first diagnostics and distinct model candidates', () => {
	const candidates: LanguageTagModelCandidate[] = [];
	const text = '{{lang|ja|我们现在书 {{Rubya|车_しょ|{{lang|zh-Hant|这}}_{{lj|门}}_忽略}}}} {{lang|zh|中文カ한}}';
	const hits = findSuspiciousLanguageTags(text, languageTagRules, candidates);
	assert.deepEqual(hits.map(({ template, code, part, reason, characters, snippet }) => [template, code, part, reason, characters, snippet]), [
		['Lang', 'ja', undefined, '疑似简体字', '们、书', '我们现在书'],
		['Rubya', undefined, '第 1 组正文', '疑似简体字', '车', '车'],
		['Lang', 'zh-Hant', undefined, '繁体中文标记中有疑似简体字', '这', '这'],
		['Lj', undefined, undefined, '疑似简体字', '门', '门'],
		['Lang', 'zh', undefined, '泛用 zh 标记，可能阻止字词转换', '', '中文カ한'],
		['Lang', 'zh', undefined, '含日文假名', 'カ', '中文カ한'],
		['Lang', 'zh', undefined, '含韩文字母', '한', '中文カ한'],
	]);
	assert.deepEqual(candidates, [{ text: '我们现在书', template: 'Lang', code: 'ja', part: undefined }]);
});
