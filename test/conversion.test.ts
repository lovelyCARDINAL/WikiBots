import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import {
	buildConversionAliases,
	fetchCGroupRedirects,
	fetchNoteTAArticles,
	fetchRevisionPages,
	fetchTemplateRedirects,
	getNoteTAGroupPlan,
	parseAllConversionPages,
	resolveGroupRules,
	verifyNoteTAAliasSnapshot,
} from '#lib/wiki/language-conversion/collect.ts';
import {
	normalizeConversionRule,
	parseLuaCGroup,
	parseSystemConversionTable,
	parseWikitextCGroup,
	parseZhConversionPhp,
	processNoteTAArticle,
	updateInvalidCGroupTalkPage,
	type SystemConversionIndex,
} from '#lib/wiki/language-conversion/helpers.ts';
import { NoteTAWriteError, processSingleNoteTAPage, updateConversionReport } from '#lib/wiki/language-conversion/report.ts';
import { processNoteTABatches, selectActiveNoteTAPages } from '#lib/wiki/language-conversion/run.ts';

Parser.config = 'moegirl';

test('normalizeConversionRule handles bidirectional, unidirectional, single-term, and excludes zh-sg/zh-mo/zh-my', () => {
	const bidir = normalizeConversionRule('zh-tw:測試; zh-cn:测试; zh-sg:测试SG; zh-mo:測試MO; zh-my:测试MY;');
	assert.deepEqual({ ...bidir?.map }, { 'zh-cn': '测试', 'zh-tw': '測試' });
	assert.equal(bidir?.normalized, 'zh-cn:测试;zh-tw:測試;');
	assert.equal(bidir?.unidirectional, false);
	assert.equal(bidir?.singleTerm, null);

	const uni = normalizeConversionRule('foo=>zh-tw:bar; zh-cn:baz=>zh-hk:qux');
	assert.equal(uni?.unidirectional, true);
	assert.equal(uni?.normalized, 'foo=>zh-tw:bar;zh-cn:baz=>zh-hk:qux;');
	assert.deepEqual(uni?.sourceTerms, ['foo', 'baz']);
	assert.deepEqual(uni?.terms.sort(), ['bar', 'baz', 'foo', 'qux']);

	const single = normalizeConversionRule('反重力');
	assert.equal(single?.singleTerm, '反重力');
	assert.equal(single?.normalized, '反重力');
	assert.deepEqual(single?.terms, ['反重力']);

	assert.equal(normalizeConversionRule('zh-cn:测试; zh-sg:测试SG'), null);
	assert.equal(normalizeConversionRule('zh-Hans-CN:测试; zh-Hant-TW:測試; zh-Hant-MO:測試MO;')?.normalized,
		'zh-cn:测试;zh-tw:測試;');
});

test('conversion aliases preserve exact names and redirects and skip collisions across variants', async () => {
	const aliasResults: Record<string, string[]> = {
		'zh-hk': ['共同-別名', '組乙', '甲的別名'],
		'zh-tw': ['組甲', '共同-別名', '甲的別名'],
		'zh-cn': ['組甲', '旧转向', '甲的別名'],
	};
	const names = ['組甲', '組乙', '旧转向'];
	const api = {
		post: (params: MwApiParams) => {
			const text = (aliasResults[String(params.variant)] ?? names).map((name, index) => `<div data-idx="${index}">${name}</div>`).join('');
			return Promise.resolve({ data: { parse: { text } } });
		},
	} as unknown as MediaWikiApi;
	const aliases = await buildConversionAliases(api, names, { 旧转向: '組甲' });
	assert.equal(aliases['共同-別名'], undefined);
	assert.equal(aliases.共同別名, undefined);
	assert.equal(aliases.甲的別名, '組甲');
	assert.equal(aliases.旧转向, '組甲');
	const options = { groupRules: { 組甲: [], 組乙: [] }, groupAlias: aliases };
	assert.equal(processNoteTAArticle('{{NoteTA|G1=共同-別名|G2=旧转向}}', options).content,
		'{{NoteTA|G1=共同-別名|G2=組甲}}');
});

test('conversion aliases reject a partial parse reply before they can drive edits', async () => {
	const api = {
		post: () => Promise.resolve({ data: { parse: { text: '<div data-idx="0">組甲</div>' } } }),
	} as unknown as MediaWikiApi;
	await assert.rejects(buildConversionAliases(api, ['組甲', '組乙']), /Incomplete group name conversion for zh-hans: 1\/2/);
});

test('NoteTA removes repeated resolved groups in numeric order, preserving conversion precedence', () => {
	const options = {
		groupRules: { PresidentsUS: [], USState: [] },
		groupAlias: { US_Senators: 'PresidentsUS' },
	};
	const result = processNoteTAArticle('{{NoteTA\n|G3=US_Senators\n|G2=USState\n|G1=PresidentsUS\n|G31=PresidentsUS\n}}', options);
	assert.equal(result.content, '{{NoteTA\n|G3=PresidentsUS\n|G2=USState\n|G31=PresidentsUS\n}}');
	assert.deepEqual(result.summaryParts, ['修正公共转换组名：US_Senators→PresidentsUS', '移除重复的公共转换组：PresidentsUS=US_Senators']);
	assert.equal(processNoteTAArticle(result.content, options).changed, false);
	const sameName = processNoteTAArticle('{{NoteTA|G1=PresidentsUS|G2=PresidentsUS}}', options);
	assert.equal(sameName.content, '{{NoteTA|G2=PresidentsUS}}');
	assert.deepEqual(sameName.summaryParts, ['移除重复的公共转换组：PresidentsUS=PresidentsUS']);
	for (const source of [
		'{{NoteTA|G1=USState|G1=PresidentsUS|G3=PresidentsUS}}',
		'{{NoteTA|G1=PresidentsUS<!-- 保留说明 -->|G3=PresidentsUS}}',
	]) {
		assert.equal(processNoteTAArticle(source, options).content, source);
	}
});

test('conversion aliases keep only explicit redirects when parse is disabled', async () => {
	const requested: string[] = [];
	const api = {
		post: (params: MwApiParams) => {
			requested.push(String(params.variant));
			if (requested.length > 1) {
				return Promise.reject(new MediaWikiApiError([{ code: 'action-notallowed', text: 'Unauthorized API call' }]));
			}
			return Promise.resolve({ data: { parse: { text: '<div data-idx="0">推测別名</div><div data-idx="1">旧转向</div>' } } });
		},
	} as unknown as MediaWikiApi;
	const aliases = await buildConversionAliases(api, ['組甲', '旧转向'], { 旧转向: '組甲' });
	assert.deepEqual({ ...aliases }, { 旧转向: '組甲' });
	assert.deepEqual(requested, ['zh-hans', 'zh-hant']);
});

test('parseZhConversionPhp parses both const and legacy array formats', () => {
	const php = `
class ZhConversion {
	public const ZH_TO_HANT = [
		'里' => '裡',
		'余思' => '餘思',
		'it\\'s' => 'it\\'s',
	];
	public static $zh2Hans = [
		'測試' => '测试',
	];
}
`;
	const index = parseZhConversionPhp(php);
	assert.equal(index.keys.has('里'), true);
	assert.equal(index.keys.has('余思'), true);
	assert.equal(index.keys.has("it's"), true);
	assert.equal(index.keys.has('測試'), true);
	assert.equal(index.maxKeyLength, 4);
});

test('parseLuaCGroup handles field ordering, long brackets, escaped quotes, and 3-arg Item()', () => {
	const lua = `
-- comment with { type = 'item', rule = 'zh-cn:ignore;zh-tw:ignore' }
local dummy = [[-- not a comment]]
import('Base')
import([[Module:CGroup/Extra]])
return {
	{ rule = [[zh-cn:软件;zh-tw:軟體]], type = 'item' },
	{ ['zh-cn'] = 'it\\'s A', ['zh-tw'] = "it's B", type = 'item' },
	Item('orig', 'zh-hans:测试;zh-hant:測試', 'desc'),
	Item(nil, [[反重力]]),
}
`;
	const parsed = parseLuaCGroup(lua);
	assert.deepEqual(parsed.transclusions, ['Base', 'Extra']);
	assert.equal(parsed.rules.includes('zh-cn:软件;zh-tw:軟體;'), true);
	assert.equal(parsed.rules.includes("zh-cn:it's A;zh-tw:it's B;"), true);
	assert.equal(parsed.rules.includes('zh-hans:测试;zh-hant:測試;'), true);
	assert.equal(parsed.rules.includes('反重力'), true);

	const redirectLua = 'return require([[Module:CGroup/Target]])';
	assert.equal(parseLuaCGroup(redirectLua).redirectTo, 'Module:CGroup/Target');

	const nestedLua = `
return {
	content = {
		{ type = 'item', ['zh-cn'] = '甲', ['zh-tw'] = '甲TW' },
		{ type = 'item', ['zh-cn'] = '乙', ['zh-tw'] = '乙TW' },
	},
}
`;
	assert.deepEqual(parseLuaCGroup(nestedLua).rules, [
		'zh-cn:甲;zh-tw:甲TW;',
		'zh-cn:乙;zh-tw:乙TW;',
	]);
});

test('resolveGroupRules excludes redirected groups from groupRules and expands transclusions recursively', () => {
	const { groupRules, redirectAliases } = resolveGroupRules({
		Base: { rules: ['zh-cn:基础;zh-tw:基礎;'], transclusions: [], redirectTo: null, pageTitle: 'Module:CGroup/Base' },
		Mid: { rules: ['zh-cn:中间;zh-tw:中間;'], transclusions: ['Base'], redirectTo: null, pageTitle: 'Module:CGroup/Mid' },
		Top: { rules: ['zh-cn:顶层;zh-tw:頂層;'], transclusions: ['Mid'], redirectTo: null, pageTitle: 'Module:CGroup/Top' },
		OldTop: { rules: [], transclusions: [], redirectTo: 'Module:CGroup/Top', pageTitle: 'Module:CGroup/OldTop' },
	});

	assert.equal('OldTop' in groupRules, false);
	assert.equal(redirectAliases.OldTop, 'Top');
	assert.deepEqual(groupRules.Top.sort(), [
		'zh-cn:基础;zh-tw:基礎;',
		'zh-cn:中间;zh-tw:中間;',
		'zh-cn:顶层;zh-tw:頂層;',
	].sort());
});

test('NoteTA group corrections preserve whitespace and comments', () => {
	const input = [
		'{{NoteTA',
		'|G1=Games',
		'|G2= \t<!-- Mario --> Mario  ',
		'<!-- keep this line -->',
		'',
		'|G3=[[Nintendo]] <!-- keep -->',
		'|1=zh-cn:触控屏幕; zh-tw:觸控螢幕;',
		'}}',
	].join('\n');
	const result = processNoteTAArticle(input, {
		groupRules: { Games: [], Nintendo: [] },
		groupAlias: { Mario: 'Nintendo' },
	});

	assert.equal(result.changed, true);
	assert.equal(result.content, input.replace('--> Mario', '--> Nintendo').replace('[[Nintendo]]', 'Nintendo'));
	assert.deepEqual(result.summaryParts, [
		'修正公共转换组名：Mario→Nintendo',
		'修正公共转换组格式：[[Nintendo]]→Nintendo',
	]);
});

test('NoteTA does not rewrite a group name split by a comment or deduplicate against its guessed target', () => {
	const input = '{{NoteTA|G1=Ma<!-- keep -->rio|1=zh-cn:甲;zh-tw:乙;}}';
	const result = processNoteTAArticle(input, {
		groupRules: { Nintendo: ['zh-cn:甲;zh-tw:乙;'] },
		groupAlias: { Mario: 'Nintendo' },
	});
	assert.equal(result.changed, false);
	assert.equal(result.content, input);
});

test('processNoteTAArticle rewrites redirected groups and strips safe inline conversions', () => {
	const systemConversion: SystemConversionIndex = {
		keys: new Set(['里', '子里', '余思']),
		maxKeyLength: 2,
	};
	const groupRules = {
		ACG: ['zh-cn:软件;zh-tw:軟體;', 'zh-hans:测试;zh-hant:測試;'],
	};
	const groupAlias = {
		OldACG: 'ACG',
	};

	const input = [
		'{{NoteTA|G1=OldACG|1=zh-tw:軟體;zh-cn:软件}}',
		'这是-{zh-hans:测试;zh-hant:測試}-文本。',
		'这里有-{zh-hans:里;zh-hant:里}-危险。',
		'-{T|zh-hans:测试;zh-hant:測試}-',
		'-{R|测试}-',
	].join('\n');

	const res = processNoteTAArticle(input, {
		groupRules,
		groupAlias,
		systemConversion,
	});

	assert.equal(res.changed, true);
	assert.match(res.content, /\{\{NoteTA\|G1=ACG\}\}/);
	assert.match(res.content, /这是測試文本。/);
	assert.match(res.content, /这里有-\{zh-hans:里;zh-hant:里\}-危险。/);
	assert.match(res.content, /-\{T\|zh-hans:测试;zh-hant:測試\}-/);
	assert.match(res.content, /-\{R\|测试\}-/);

	const followedBySys = processNoteTAArticle(
		'{{NoteTA|1=zh-hans:测试;zh-hant:測試}}\n-{zh-hans:测试;zh-hant:測試}-里',
		{ groupRules: {}, groupAlias: {}, systemConversion },
	);
	assert.equal(followedBySys.changed, true);
	assert.match(followedBySys.content, /測試里$/);
});

test('processNoteTAArticle preserves inline conversions when systemConversion is null', () => {
	const res = processNoteTAArticle('{{NoteTA|1=zh-hans:测试;zh-hant:測試}}\n-{zh-hans:测试;zh-hant:測試}-', {
		groupRules: {},
		groupAlias: {},
		systemConversion: null,
	});
	assert.equal(res.changed, false);
});

test('processNoteTAArticle creates NoteTA when absent, reuses emptied NoteTA, and splits past 30 rules', () => {
	const systemConversion: SystemConversionIndex = { keys: new Set(['测试']), maxKeyLength: 2 };

	const noNoteTA = processNoteTAArticle('正文-{H|zh-hans:你好;zh-hant:妳好}-和-{A|zh-hans:世界;zh-hant:世界}-。', {
		groupRules: {},
		groupAlias: {},
		systemConversion,
	});
	assert.equal(noNoteTA.changed, true);
	assert.match(noNoteTA.content, /^\{\{NoteTA\n\|1=zh-hans:你好;zh-hant:妳好\n?\|2=zh-hans:世界;zh-hant:世界\n?\}\}\n正文/);

	const emptiedNoteTA = processNoteTAArticle('{{NoteTA|G1=ACG|1=zh-cn:软件;zh-tw:軟體}}\n-{H|zh-hans:你好;zh-hant:妳好}-', {
		groupRules: { ACG: ['zh-cn:软件;zh-tw:軟體;'] },
		groupAlias: {},
		systemConversion,
	});
	assert.equal(emptiedNoteTA.changed, true);
	assert.match(emptiedNoteTA.content, /\{\{NoteTA\|G1=ACG\|1=zh-hans:你好;zh-hant:妳好\}\}/);

	const fullParams = Array.from({ length: 30 }, (_, i) => `${i + 1}=zh-hans:词${i};zh-hant:詞${i}`).join('|');
	const splitRes = processNoteTAArticle(`{{NoteTA|${fullParams}}}\n-{H|zh-hans:新增;zh-hant:新增}-`, {
		groupRules: {},
		groupAlias: {},
		systemConversion,
	});
	assert.equal(splitRes.changed, true);
	assert.match(splitRes.content, /\}\}\n\{\{NoteTA\n\|1=zh-hans:新增;zh-hant:新增\n?\}\}\n/);

	const deletedRes = processNoteTAArticle('-{-|zh-hans:保留;zh-hant:保留}-\n-{H|zh-hans:保留;zh-hant:保留}-', {
		groupRules: {},
		groupAlias: {},
		systemConversion,
	});
	assert.equal(deletedRes.changed, false);
});

test('updateInvalidCGroupTalkPage adds, updates, and removes Invalid CGroup template', () => {
	const added = updateInvalidCGroupTalkPage('== 讨论 ==\n内容', ['MissingGroup']);
	assert.equal(added.changed, true);
	assert.equal(added.content, '{{Invalid CGroup|MissingGroup}}\n== 讨论 ==\n内容');

	const unchanged = updateInvalidCGroupTalkPage(added.content, ['MissingGroup']);
	assert.equal(unchanged.changed, false);

	const updated = updateInvalidCGroupTalkPage(added.content, ['GroupA', 'GroupB']);
	assert.equal(updated.changed, true);
	assert.match(updated.content, /^\{\{Invalid CGroup\|GroupA\|GroupB\}\}/);

	const removed = updateInvalidCGroupTalkPage(updated.content, []);
	assert.equal(removed.changed, true);
	assert.equal(removed.removed, true);
	assert.equal(removed.content, '== 讨论 ==\n内容');
	assert.equal(updateInvalidCGroupTalkPage(`${added.content }\n{{Invalid CGroup|Other}}`, []).content, '== 讨论 ==\n内容\n');
});

test('unregistered group notices encode multiline labels and retain only controlled equals escapes', () => {
	const template = 'Template:Unregistered CGroup';
	const group = 'IT\n1=zh-hans:360杀毒; zh-hant:360殺毒;\n2=其他 {{Test|name=value}}';
	const old = `{{Unregistered CGroup|${group}}}\n讨论內容`;
	const next = updateInvalidCGroupTalkPage(old, [group, 'Name=Other', '正常 Group_2 / G-2'], template);
	const encoded = 'IT&#10;1{{=}}zh-hans&#58;360杀毒&#59; zh-hant&#58;360殺毒&#59;'
		+ '&#10;2{{=}}其他 &#123;&#123;Test&#124;name{{=}}value&#125;&#125;';
	const expected = `{{Unregistered CGroup|${encoded}|Name{{=}}Other|正常 Group_2 / G-2}}\n讨论內容`;
	assert.deepEqual(next, { changed: true, content: expected, removed: false });
	const root = Parser.parse(next.content);
	const [notice, ...nestedTemplates] = root.querySelectorAll('template');
	assert.deepEqual(nestedTemplates, []);
	assert.deepEqual(notice.getKeys(), ['1', '2', '3']);
	assert.equal(notice.getValue('1'), encoded);
	assert.equal(notice.getValue('2'), 'Name{{=}}Other');
	assert.equal(notice.getValue('3'), '正常 Group_2 / G-2');
	assert.ok(root.querySelectorAll('magic-word').every((token) => token.name === '='));
	assert.equal(updateInvalidCGroupTalkPage('', [group, 'Name{{=}}Other', '正常 Group_2 / G-2'], template).content, expected.split('\n讨论內容')[0]);
	assert.deepEqual(updateInvalidCGroupTalkPage(expected, [group, 'Name=Other', '正常 Group_2 / G-2'], template), {
		changed: false, content: expected, removed: false,
	});
	assert.deepEqual(updateInvalidCGroupTalkPage(expected, [], template), {
		changed: true, content: '讨论內容', removed: true,
	});
});

test('unregistered group notices keep markup-looking labels literal across a second parse and rewrite noncanonical old notices', () => {
	const value = 'A __EXAMPLE__ [[Demo|label]] <small>word</small> &amp;';
	const encoded = 'A &#95;&#95;EXAMPLE&#95;&#95; &#91;&#91;Demo&#124;label&#93;&#93; &#60;small&#62;word&#60;/small&#62; &#38;amp&#59;';
	const result = updateInvalidCGroupTalkPage('', [value]);
	assert.equal(result.content, `{{Invalid CGroup|${encoded}}}`);
	const parameter = Parser.parse(result.content).querySelector('template')?.getValue('1');
	// Simulate a notice template interpolating the already-expanded argument into a link.
	const reparsedLabel = Parser.parse(`[[Module:CGroup/Example|${parameter}]]`);
	assert.equal(reparsedLabel.querySelectorAll('link').length, 1);
	assert.deepEqual(reparsedLabel.querySelectorAll('template,magic-word,html'), []);
	// The full, malformed label need not be a valid link title.
	const reparsedTitle = Parser.parse(`[[Module:CGroup/${parameter}|${parameter}]]`);
	assert.deepEqual(reparsedTitle.querySelectorAll('template,magic-word,html'), []);
	const explicitlyNumbered = '{{Invalid CGroup|1=Name}}';
	assert.equal(updateInvalidCGroupTalkPage(explicitlyNumbered, ['Name']).changed, false);
	assert.equal(updateInvalidCGroupTalkPage('{{Invalid CGroup|2=Name}}', ['Name']).content, '{{Invalid CGroup|Name}}');
	const legacy = '{{Invalid CGroup|1=Name<!-- example -->}}\n讨论內容';
	assert.equal(updateInvalidCGroupTalkPage(legacy, ['Name']).content, '{{Invalid CGroup|Name}}\n讨论內容');
});

test('group collection ignores display conversions but keeps real CItems and global conversion tags', () => {
	const display = 'zh-cn:甲;zh-tw:乙';
	const group = parseWikitextCGroup([
		`-{T|${ display }}-`,
		`-{${ display }}-`,
		`-{-|${ display }}-`,
		'{{CItem|ignored|display=yes}}',
		'<noinclude>-{H|页面示例}-</noinclude>',
		'<includeonly>-{H|仅嵌入}-</includeonly>',
		'{{CItem|余思{{=}}>zh-tw:餘思|original=ignored}}',
		'-{A|zh-cn:丙;zh-tw:丁}-',
		'-{H|戊}-',
	].join('\n'));
	assert.deepEqual(group.rules, ['余思=>zh-tw:餘思;', '仅嵌入', 'zh-cn:丙;zh-tw:丁;', '戊']);
	const article = `{{NoteTA|G1=Group|1=${ display }}}`;
	assert.equal(processNoteTAArticle(article, { groupRules: { Group: group.rules }, groupAlias: {} }).content, article);
});

test('Lua collection recognizes legacy redirects and multiline Items without interpreting strings as code', () => {
	for (const input of [
		'return require [[Module:CGroup/Target]]',
		'return { name = "Target" }',
		'return--[[comment]]require "Module:CGroup/Target"',
		'\n #重新導向 [[Module:CGroup/Target]]',
	]) {
		assert.equal(parseLuaCGroup(input).redirectTo, 'Module:CGroup/Target', input);
	}
	const group = parseLuaCGroup([
		"local dummy = [[return require('Module:CGroup/Bogus'); import('Bogus'); Item(nil, 'Other')]]",
		'return { content = {',
		'Item(nil, "zh-cn:甲;" .. -- explanation',
		'  [=[zh-tw:乙]=]),',
		'{ type = "item", rule = "zh-cn:丙;" .. "zh-tw:丁" },',
		'} }',
	].join('\n'));
	assert.deepEqual(group.rules.sort(), ['zh-cn:丙;zh-tw:丁;', 'zh-cn:甲;zh-tw:乙;'].sort());
	assert.deepEqual(group.transclusions, []);
	assert.equal(group.redirectTo, null);
	assert.ok(parseLuaCGroup('return false').error);

	const concatKvLua = [
		"return { { type = 'item', ['zh-cn'] = '甲' .. '乙', ['zh-tw'] = '丙' .. [[丁]],",
		"note = [[ ['zh-cn'] = '假', ['zh-tw'] = '錯' ]] } }",
	].join('\n');
	assert.deepEqual(parseLuaCGroup(concatKvLua).rules, ['zh-cn:甲乙;zh-tw:丙丁;']);
	const dynamicKvLua = "return { { type = 'item', ['zh-cn'] = '甲' .. suffix, ['zh-tw'] = '乙', ['zh-hk'] = '丙' } }";
	assert.deepEqual(parseLuaCGroup(dynamicKvLua).rules, []);
});

test('Wiki module redirects and aliases resolve before expanding included CGroup rules', async () => {
	const luaPage = (title: string, content: string) => ({ title, ns: 828, revisions: [{ content }] });
	const moduleTitles = ['Target', 'Old', 'Top', 'CycleA', 'CycleB', 'Fragment', 'OutsideGroup'].map((name) => `Module:CGroup/${ name}`);
	const [target, old, top, cycleA, cycleB, fragment, outsideGroup] = moduleTitles;
	const api = {
		post: (params: MwApiParams) => {
			if (params.prop === 'redirects') {
				assert.equal(params.rdprop, 'title');
				return Promise.resolve({ data: { query: { pages: [{ title: old, redirects: [
					{ title: 'Module:CGroup/Older' },
					{ title: 'Template:Other' },
					{ title: 'Module:CGroup/Old/doc' },
				] }] } } });
			}
			if (!params.rvcontinue) {
				return Promise.resolve({ data: { query: { pages: [luaPage(target, "return { Item(nil, '甲') }")] }, 'continue': { rvcontinue: 'next' } } });
			}
			return Promise.resolve({ data: { query: { pages: [
				{ title: target, ns: 828 },
				luaPage(old, `#REDIRECT [[${ target }]]`),
				luaPage(top, "import('Older')\nreturn {}"),
				luaPage(cycleA, "return { name = 'CycleB' }"),
				luaPage(cycleB, "return { name = 'CycleA' }"),
				luaPage(fragment, '#REDIRECT [[Module:CGroup/Target#说明]]'),
				luaPage(outsideGroup, '#REDIRECT [[Template:Target]]'),
			] } } });
		},
	} as unknown as MediaWikiApi;
	const parsed = await parseAllConversionPages(api, moduleTitles.map((title) => ({ title, ns: 828 })));
	const wikiRedirects = await fetchCGroupRedirects(api, moduleTitles);
	const { groupRules, redirectAliases } = resolveGroupRules(parsed.rawGroupData, wikiRedirects);
	assert.deepEqual({ ...groupRules }, { Target: ['甲'], Top: ['甲'] });
	assert.deepEqual({ ...redirectAliases }, { Old: 'Target', Older: 'Target' });
	assert.equal(parsed.conversionOfPage[old].redirectTo, target);
	assert.equal(parsed.conversionOfPage[fragment].redirectTo, 'Module:CGroup/Target#说明');
	assert.equal(processNoteTAArticle('{{NoteTA|G1=Old}}', { groupRules, groupAlias: redirectAliases }).content, '{{NoteTA|G1=Target}}');
});

test('NoteTA keeps proven runtime aliases but still corrects redirects that would load different data', async () => {
	const rule = 'zh-cn:甲;zh-tw:乙;';
	const pages = [
		['Module:CGroup/Nintendo', `return { name = 'Nintendo', content = { Item(nil, '${ rule }') } }`],
		['Module:CGroup/Mario', "return require('Module:CGroup/Nintendo')"],
		['Module:CGroup/Older', "return require('Module:CGroup/Mario')"],
		['Module:CGroup/NameOnly', "return { name = 'Nintendo' }"],
		['Module:CGroup/NoData', 'return { metadata = { content = {} } }'],
		['Module:CGroup/Fallback', "return require('Module:CGroup/NoData')"],
		['Template:CGroup/Legacy', '#REDIRECT [[Template:CGroup/Nintendo]]'],
		['Template:CGroup/TemplateTarget', `-{H|${ rule }}-`],
		['Template:CGroup/TemplateAlias', '#REDIRECT [[Template:CGroup/TemplateTarget]]'],
		['Template:CGroup/DoubleAlias', '#REDIRECT [[Template:CGroup/TemplateAlias]]'],
		['Template:CGroup/ToModule', '#REDIRECT [[Module:CGroup/Nintendo]]'],
		['Template:CGroup/FragmentAlias', '#REDIRECT [[Template:CGroup/TemplateTarget#Rules]]'],
		['Template:CGroup/ShadowedAlias', '#REDIRECT [[Template:CGroup/TemplateTarget]]'],
		['Module:CGroup/WikiModRedirect', '#REDIRECT [[Module:CGroup/Nintendo]]'],
		['Module:CGroup/Star Wars', `return { name = 'Star Wars', content = { Item(nil, '${ rule }') } }`],
		['Module:CGroup/SW Alias', "return require('Module:CGroup/Star Wars')"],
		['Template:CGroup/Space Target', `-{H|${ rule }}-`],
		['Template:CGroup/Space Alias', '#REDIRECT [[Template:CGroup/Space Target]]'],
	].map(([title, content], i) => ({ title, ns: title.startsWith('Module:') ? 828 : 10, revisions: [{ content, revid: i + 1 }] }));
	const api = { post: () => Promise.resolve({ data: { query: { pages } } }) } as unknown as MediaWikiApi;
	const { rawGroupData } = await parseAllConversionPages(api, pages);
	const { groupRules, redirectAliases } = resolveGroupRules(rawGroupData);
	const { rules: noteTAGroupRules, aliasChecks } = getNoteTAGroupPlan(rawGroupData, groupRules, redirectAliases, new Set([
		...pages.filter((page) => page.ns === 828).map((page) => page.title.replaceAll(' ', '_')),
		'Module:CGroup/ShadowedAlias',
	]));
	assert.equal(Object.hasOwn(groupRules, 'Mario'), false);
	assert.deepEqual(noteTAGroupRules.Mario, [rule]);
	assert.deepEqual(noteTAGroupRules.Older, [rule]);
	assert.deepEqual(noteTAGroupRules.TemplateAlias, [rule]);
	assert.deepEqual(noteTAGroupRules.FragmentAlias, [rule]);
	assert.deepEqual(noteTAGroupRules['SW Alias'], [rule]);
	assert.deepEqual(noteTAGroupRules['Space Alias'], [rule]);
	assert.equal(aliasChecks.has('FragmentAlias'), true);
	assert.equal(aliasChecks.has('Space Alias'), true);
	assert.deepEqual(Object.fromEntries(aliasChecks.get('Older')?.revisions ?? []), {
		'Module:CGroup/Older': 3,
		'Module:CGroup/Mario': 2,
		'Module:CGroup/Nintendo': 1,
	});
	assert.deepEqual(Object.fromEntries(aliasChecks.get('SW Alias')?.revisions ?? []), {
		'Module:CGroup/SW_Alias': 16,
		'Module:CGroup/Star_Wars': 15,
	});
	for (const alias of ['NameOnly', 'Fallback', 'Legacy', 'ShadowedAlias', 'DoubleAlias', 'ToModule', 'WikiModRedirect']) {
		assert.equal(Object.hasOwn(noteTAGroupRules, alias), false, alias);
	}

	const options = { groupRules: noteTAGroupRules, groupAlias: { ...redirectAliases, marioo: 'Nintendo' } };
	const result = processNoteTAArticle(`{{NoteTA|G1=Mario|G2=TemplateAlias|1=${ rule }}}`, options);
	assert.equal(result.content, '{{NoteTA|G1=Mario|G2=TemplateAlias}}');
	assert.deepEqual(result.summaryParts, ['移除与公共转换组重复的NoteTA规则']);
	assert.deepEqual(result.unregisteredGroups, []);
	for (const alias of ['Older', 'FragmentAlias']) {
		const deduped = processNoteTAArticle(`{{NoteTA|G1=${ alias}|1=${ rule}}}`, options);
		assert.equal(deduped.content, `{{NoteTA|G1=${ alias}}}`);
		assert.deepEqual(deduped.unregisteredGroups, []);
		assert.deepEqual(deduped.summaryParts, ['移除与公共转换组重复的NoteTA规则']);
	}
	assert.equal(processNoteTAArticle('{{NoteTA|G1=Legacy|G2=NameOnly|G3=Marioo}}', options).content,
		'{{NoteTA|G3=Nintendo}}');
});

test('NoteTA saves deduplication only while a referenced template alias snapshot is current', async () => {
	const rule = 'zh-cn:甲;zh-tw:乙;';
	const source = {
		title: 'Article',
		revisions: [{ revid: 123, content: `{{NoteTA|G1=Space Alias|1=${ rule}}}` }],
	};
	const groupRules = { 'Space Alias': [rule] };
	const aliasChecks = new Map([ ['Space Alias', { redirects: new Map<string, string>(), revisions: new Map<string, number | null>([
		['Module:CGroup/Space_Alias', null],
		['Module:CGroup/Space_Target', null],
		['Template:CGroup/Space_Alias', 11],
		['Template:CGroup/Space_Target', 12],
	]) }] ]);
	for (const change of ['module', 'revision', 'missing response', 'none']) {
		const writes: MwApiParams[] = [];
		let checks = 0;
		const api = {
			post: (params: MwApiParams) => {
				assert.equal(params.prop, 'info');
				assert.deepEqual(new Set(String(params.titles).split('|')), new Set(aliasChecks.get('Space Alias')?.revisions.keys()));
				checks++;
				const pages = [
					{ title: 'Module:CGroup/Space Alias', missing: change !== 'module' },
					{ title: 'Module:CGroup/Space Target', missing: true },
					{ title: 'Template:CGroup/Space Alias', lastrevid: 11 },
					{ title: 'Template:CGroup/Space Target', lastrevid: change === 'revision' ? 22 : 12 },
				];
				return Promise.resolve({ data: { query: { pages: change === 'missing response' ? pages.slice(1) : pages } } });
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await processSingleNoteTAPage(api, source, groupRules, {}, new Set(), null, ['Template:NoteTA'], {
			validateGroupSnapshot: (groups) => verifyNoteTAAliasSnapshot(api, groups, aliasChecks),
		});
		assert.equal(checks, 1, change);
		assert.equal(writes.length, change === 'none' ? 1 : 0, change);
		if (change === 'none') {
			assert.equal(writes[0].text, '{{NoteTA|G1=Space Alias}}');
			assert.equal(writes[0].baserevid, 123);
			assert.equal(await verifyNoteTAAliasSnapshot(api, new Set(['Nintendo']), aliasChecks), true);
			assert.equal(checks, 1, 'untracked groups do not make extra requests');
		}
	}
});

test('NoteTA checks the Lua forwarding chain and imported rules before saving', async () => {
	const rule = 'zh-cn:甲;zh-tw:乙;';
	const pages = [
		['Alias', "return require('Module:CGroup/Forward')"],
		['Forward', "return require('Module:CGroup/Target')"],
		['Target', "import('ImportAlias'); return { content = {} }"],
		['ImportAlias', "return require('Module:CGroup/ImportHop')"],
		['ImportHop', "return require('Module:CGroup/Imported')"],
		['Imported', `return { content = { Item(nil, '${ rule }') } }`],
	].map(([name, content], i) => ({ title: `Module:CGroup/${name}`, ns: 828, revisions: [{ content, revid: i + 1 }] }));
	const scanApi = { post: () => Promise.resolve({ data: { query: { pages } } }) } as unknown as MediaWikiApi;
	const { rawGroupData } = await parseAllConversionPages(scanApi, pages);
	const { groupRules, redirectAliases } = resolveGroupRules(rawGroupData);
	const moduleTitles = new Set(pages.map(({ title }) => title));
	const plan = getNoteTAGroupPlan(rawGroupData, groupRules, redirectAliases, moduleTitles);
	const article = { title: 'Article', revisions: [{ revid: 123, content: `{{NoteTA|G1=Alias|1=${ rule }}}` }] };
	const expectedTitles = new Set(pages.map(({ title }) => title));

	for (const staleTitle of [undefined, 'Module:CGroup/Imported', 'missing snapshot']) {
		const writes: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => {
				assert.notEqual(staleTitle, 'missing snapshot');
				assert.equal(params.prop, 'info');
				assert.deepEqual(new Set(String(params.titles).split('|')), expectedTitles);
				const current = pages.map(({ title, revisions: [{ revid }] }) => ({
					title,
					lastrevid: staleTitle === title ? revid + 100 : revid,
				}));
				return Promise.resolve({ data: { query: { pages: current } } });
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		const checks = staleTitle === 'missing snapshot'
			? getNoteTAGroupPlan(
				{ ...rawGroupData, Imported: { ...rawGroupData.Imported, revid: undefined } },
				groupRules,
				redirectAliases,
				moduleTitles,
			).aliasChecks
			: plan.aliasChecks;
		await processSingleNoteTAPage(api, article, plan.rules, redirectAliases, new Set(), null, ['Template:NoteTA'], {
			validateGroupSnapshot: (groups) => verifyNoteTAAliasSnapshot(api, groups, checks),
		});
		assert.deepEqual(writes.map(({ text }) => text), staleTitle === undefined ? ['{{NoteTA|G1=Alias}}'] : [], staleTitle);
	}
});

test('NoteTA verifies Wiki redirects and includes rules from underscore transclusions', async () => {
	const rule = 'zh-cn:甲;zh-tw:乙;';
	const [from, to] = ['Module:CGroup/WikiRedir', 'Module:CGroup/CanonicalDep'];
	const pages = [
		{ title: 'Module:CGroup/Alias', ns: 828, revisions: [{ content: "return require('Module:CGroup/Target')", revid: 1 }] },
		{ title: 'Module:CGroup/Target', ns: 828, revisions: [{ content: "import('Missing'); import('WikiRedir'); return { content = {} }", revid: 2 }] },
		{ title: to, ns: 828, revisions: [{ content: `return { content = { Item(nil, '${ rule }') } }`, revid: 3 }] },
		{ title: 'Template:CGroup/TplAlias', ns: 10, revisions: [{ content: '#REDIRECT [[Template:CGroup/TplTarget]]', revid: 4 }] },
		{ title: 'Template:CGroup/TplTarget', ns: 10, revisions: [{ content: '{{CGroup/Star_Wars}}', revid: 5 }] },
		{ title: 'Template:CGroup/Star Wars', ns: 10, revisions: [{ content: `-{H|${ rule }}-`, revid: 6 }] },
	];
	const scanApi = {
		post: (params: MwApiParams) => Promise.resolve({
			data: { query: { pages: params.prop === 'redirects' ? [{ title: to, redirects: [{ title: from }] }] : pages } },
		}),
	} as unknown as MediaWikiApi;
	const { rawGroupData } = await parseAllConversionPages(scanApi, pages);
	const wikiRedirects = await fetchCGroupRedirects(scanApi, [to]);
	const { groupRules, redirectAliases } = resolveGroupRules(rawGroupData, wikiRedirects);
	const moduleTitles = new Set(pages.filter((page) => page.ns === 828).map((page) => page.title));
	const { rules, aliasChecks } = getNoteTAGroupPlan(rawGroupData, groupRules, redirectAliases, moduleTitles, wikiRedirects);
	assert.deepEqual(Object.fromEntries(aliasChecks.get('Alias')?.redirects ?? []), { [from]: to });
	const shadowed = getNoteTAGroupPlan(rawGroupData, groupRules, redirectAliases, moduleTitles, {
		WikiRedir: { from, to: 'Template:CGroup/CanonicalDep' },
	});
	assert.equal(shadowed.aliasChecks.get('Alias'), null);
	assert.deepEqual(rules.TplAlias, [rule]);
	assert.equal(aliasChecks.get('TplAlias')?.revisions.get('Template:CGroup/Star_Wars'), 6);
	assert.equal(processNoteTAArticle(`{{NoteTA|G1=TplAlias|1=${ rule }}}`, { groupRules: rules, groupAlias: redirectAliases }).content,
		'{{NoteTA|G1=TplAlias}}');

	const article = { title: 'Article', revisions: [{ revid: 123, content: `{{NoteTA|G1=Alias|1=${ rule }}}` }] };
	const info = pages.filter((page) => page.ns === 828).map(({ title, revisions: [{ revid }] }) => ({ title, lastrevid: revid }));
	const replies = [
		{ redirects: [{ from, to }], mayWrite: true },
		{ redirects: [{ from, to: 'Module:CGroup/New' }], mayWrite: false },
		{ redirects: [{ from, to, tofragment: 'Section' }], mayWrite: false },
		{ redirects: [], mayWrite: false },
	];
	for (const { redirects, mayWrite } of replies) {
		const writes: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => {
				if (params.redirects) {
					assert.equal(params.titles, from);
					return Promise.resolve({ data: { query: { redirects } } });
				}
				assert.equal(params.prop, 'info');
				assert.deepEqual(String(params.titles).split('|'), info.map(({ title }) => title));
				return Promise.resolve({ data: { query: { pages: info } } });
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await processSingleNoteTAPage(api, article, rules, redirectAliases, new Set(), null, ['Template:NoteTA'], {
			validateGroupSnapshot: (groups) => verifyNoteTAAliasSnapshot(api, groups, aliasChecks),
		});
		assert.deepEqual(writes.map(({ text }) => text), mayWrite ? ['{{NoteTA|G1=Alias}}'] : []);
	}
});

test('NoteTA queries registered templates together and keeps the newest valid touched across continuation', async () => {
	const canonical = 'Template:NoteTA';
	const alias = 'Template:Noteta';
	const touched = '2026-12-01T00:00:00Z';
	const queries: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			queries.push(params);
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: canonical, redirects: [{ title: alias }] }] } } });
			}
			assert.equal(params.generator, 'transcludedin');
			assert.equal(params.prop, 'info');
			assert.equal(params.gtinamespace, '0');
			assert.equal(params.titles, `${canonical}|${alias}`);
			const pages = params.gticontinue ? [
				{ title: 'Shared', ns: 0, touched: '2026-07-01T00:00:00Z' },
				{ title: 'Recovered', ns: 0, touched },
				{ title: 'Invalid only', ns: 0, touched: 'invalid' },
				{ title: 'Alias only', ns: 0, touched },
			] : [
				{ title: 'Shared', ns: 0, touched },
				{ title: 'Recovered', ns: 0, touched: 'invalid' },
				{ title: 'Draft:Moved page', ns: 118, touched },
			];
			return Promise.resolve({ data: {
				query: { pages },
				...params.gticontinue ? {} : { 'continue': { gticontinue: 'next', 'continue': '||info' } },
			} });
		},
	} as unknown as MediaWikiApi;
	const templates = await fetchTemplateRedirects(api, canonical);
	assert.deepEqual(await fetchNoteTAArticles(api, templates), new Map([
		['Shared', touched], ['Recovered', touched], ['Invalid only', undefined], ['Alias only', touched],
	]));
	assert.deepEqual(queries.slice(1).map((q) => [q.titles, q.gticontinue, q.continue]), [
		[`${canonical}|${alias}`, undefined, undefined], [`${canonical}|${alias}`, 'next', '||info'],
	]);
});

test('NoteTA checks existence only for notice subjects not already fetched by the generator', async () => {
	const touched = '2026-12-01T00:00:00Z';
	const old = '2026-08-01T00:00:00Z';
	const pages = new Map([ ['Recent', touched], ['Old', old], ['Old with notice', old] ]);
	const notices = new Set(['Talk:Old_with_notice', 'Talk:Notice_only', 'Talk:Missing']);
	const api = {
		post: (params: MwApiParams) => {
			assert.equal(params.prop, 'info');
			assert.equal(params.titles, 'Notice_only|Missing');
			return Promise.resolve({ data: { query: { pages: [
				{ title: 'Notice only' }, { title: 'Missing', missing: true },
			] } } });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual(await selectActiveNoteTAPages(api, pages, notices, Date.parse('2026-11-01T00:00:00Z')), [
		'Recent', 'Old with notice', 'Notice only',
	]);
});

test('processNoteTAArticle uses canonical and registered template titles without folding the entire name', () => {
	const systemConversion: SystemConversionIndex = { keys: new Set(['测试']), maxKeyLength: 2 };
	const options = { groupRules: { ACG: ['zh-cn:软件;zh-tw:軟體;'] }, groupAlias: {}, systemConversion };
	const unregistered = '{{noteta|G1=ACG|1=zh-cn:软件;zh-tw:軟體}}';
	assert.equal(processNoteTAArticle(unregistered, options).content, unregistered);
	assert.equal(processNoteTAArticle('{{noteTA|G1=ACG|1=zh-cn:软件;zh-tw:軟體}}', options).content, '{{noteTA|G1=ACG}}');
	const res = processNoteTAArticle('{{noteta|1=zh-hans:测试;zh-hant:測試}}\n-{zh-hans:测试;zh-hant:測試}-', {
		...options,
		noteTATemplates: ['Template:NoteTA', 'Template:Noteta'],
	});
	assert.equal(res.content, '{{noteta|1=zh-hans:测试;zh-hant:測試}}\n測試');
});

test('nested converters stay intact and never count as CGroup coverage', () => {
	const systemConversion: SystemConversionIndex = { keys: new Set(['无关']), maxKeyLength: 2 };
	for (const nestedConv of ['-{A|zh-cn:-{H|甲}-;zh-tw:乙}-', '-{H|zh-cn:甲;zh-tw:-{R|乙}-}-']) {
		assert.equal(processNoteTAArticle(nestedConv, { groupRules: {}, groupAlias: {}, systemConversion }).content, nestedConv);
		assert.deepEqual(parseWikitextCGroup(nestedConv).rules, []);
	}
});

test('project table parsing strips comments and preserves per-language rules and vocabulary', () => {
	const body = '-{\n* 甲 => 乙 // 說明 ;\n* 丙 => 丁// 說明 ;\n}-';
	const traditional = parseSystemConversionTable(body, 'zh-tw');
	assert.deepEqual(traditional.vocabularies, ['丁', '丙', '乙', '甲']);
	assert.deepEqual(traditional.rules, ['甲=>zh-tw:乙;', '丙=>zh-tw:丁;']);
	const simplified = parseSystemConversionTable('* 甲 => 戊;', 'zh-cn');
	assert.deepEqual(simplified.rules, ['甲=>zh-cn:戊;']);
});

test('NoteTA deduplication uses all groups and preserves effective overrides and deleted conversions', () => {
	const rule = 'zh-cn:甲;zh-tw:乙';
	const other = 'zh-cn:甲;zh-tw:丙';
	const options = {
		groupRules: { Group: [`${rule };`] },
		groupAlias: {},
		systemConversion: { keys: new Set(['無關']), maxKeyLength: 2 },
	};
	const dedup = processNoteTAArticle(`{{NoteTA|1=${ rule }}}\n{{NoteTA|G1=Group}}`, options);
	assert.equal(dedup.content.trim(), '{{NoteTA|G1=Group}}');
	for (const input of [
		`{{NoteTA|1=${ rule }|1=${ rule }}}`,
		`{{NoteTA|G1=Group|1=${ rule }|2=${ other }|3=${ rule }}}`,
		`{{NoteTA|1=${ rule }}}\n-{-|${ rule }}-\n-{${ rule }}-`,
		`{{NoteTA|31=${ rule }}}\n-{${ rule }}-`,
	]) {
		assert.equal(processNoteTAArticle(input, options).content, input);
	}
});

test('conversion edits protect existing revisions and create only explicitly missing talk pages', async () => {
	const edits: MwApiParams[] = [];
	let talkPage: object = { title: 'Talk:Demo', revisions: [{ revid: 21, content: '討論' }] };
	let reportContent = '舊報表';
	const api = {
		post: (params: MwApiParams) => {
			assert.equal(params.rvprop, 'ids|content');
			const page = params.titles === 'Talk:Demo' ? talkPage : { title: params.titles, revisions: [{ revid: 31, content: reportContent }] };
			return Promise.resolve({ data: { query: { pages: [page] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			edits.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	const article = { title: 'Demo', revisions: [{ revid: 11, content: '{{NoteTA|G1=Old|G2=Missing|1=甲}}' }] };
	await processSingleNoteTAPage(api, article, { Group: ['甲'] }, { Old: 'Group' }, new Set());
	assert.equal(edits[0].baserevid, 11);
	assert.equal(edits[1].baserevid, 21);
	assert.equal(edits[1].nocreate, true);

	talkPage = { title: 'Talk:Demo', missing: true };
	await processSingleNoteTAPage(api, article, { Group: ['甲'] }, { Old: 'Group' }, new Set());
	assert.equal(edits[3].baserevid, undefined);
	assert.equal(edits[3].createonly, true);

	await updateConversionReport(api, 'Report', '新報表', '簡介', '更新');
	assert.equal(edits[4].baserevid, 31);
	reportContent = String(edits[4].text).replace(/^\* 生成时间：.*$/m, '* 生成时间：上一次运行');
	await updateConversionReport(api, 'Report', '新報表', '簡介', '更新');
	talkPage = { title: 'Talk:Demo', revisions: [{ revid: 21 }] };
	await assert.rejects(processSingleNoteTAPage(api, {
		title: 'Demo', revisions: [{ revid: 11, content: '{{NoteTA|G1=Missing}}' }],
	}, {}, {}, new Set()), /无法读取讨论页内容/);
	assert.equal(edits.length, 5);
});

test('cleared Invalid CGroup talk pages are deleted when permitted and blanked otherwise', async () => {
	for (const canDelete of [true, false]) {
		const calls: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => {
				if (params.meta === 'userinfo') {
					return Promise.resolve({ data: { query: { userinfo: { rights: canDelete ? ['edit', 'delete'] : ['edit'] } } } });
				}
				return Promise.resolve({
					data: { query: { pages: [{ title: 'Talk:Demo', revisions: [{ revid: 21, content: '{{Invalid CGroup|Missing}}' }] }] } },
				});
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				calls.push(params);
				return Promise.resolve({ data: params.action === 'delete' ? { 'delete': { title: 'Talk:Demo' } } : { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;

		await processSingleNoteTAPage(
			api,
			{ title: 'Demo', revisions: [{ revid: 11, content: '{{NoteTA|G1=Group}}' }] },
			{ Group: ['甲'] },
			{},
			new Set(['Talk:Demo']),
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].action, canDelete ? 'delete' : 'edit');
		if (canDelete) {
			assert.equal(calls[0].title, 'Talk:Demo');
			assert.equal(calls[0].tags, 'Bot');
			assert.equal(calls[0].reason, 'CGroup已全部修复，移除{{Invalid CGroup}}并删除空白讨论页');
		} else {
			assert.equal(calls[0].text, '');
			assert.equal(calls[0].summary, '移除{{Invalid CGroup}}');
			assert.equal(calls[0].baserevid, 21);
		}
	}
});

test('fetchRevisionPages isolates and skips unreadable pages without dropping readable siblings', async () => {
	const api = {
		post: (params: MwApiParams) => {
			const titles = params.titles as string[];
			if (titles.includes('瘟疫公司')) {
				return Promise.reject(new Error('您不被允许查看瘟疫公司。'));
			}
			if (titles.includes('Secret')) {
				return Promise.reject(new MediaWikiApiError([{ code: 'cantread', text: 'Read denied' }]));
			}
			if (titles.includes('Broken')) {
				return Promise.reject(new Error('unexpected failure'));
			}
			return Promise.resolve({
				data: {
					query: {
						pages: titles.map((title) => ({ title, revisions: [{ revid: 1, content: `body:${title}` }] })),
					},
				},
			});
		},
	} as unknown as MediaWikiApi;

	const pages = await fetchRevisionPages(api, ['A', '瘟疫公司', 'B', 'Secret', 'C']);
	assert.deepEqual(pages.map((p) => p.title), ['A', 'B', 'C']);

	await assert.rejects(fetchRevisionPages(api, ['A', 'Broken']), /unexpected failure/);
});

test('fetchRevisionPages propagates global denial without splitting even a small batch', async () => {
	for (const code of ['readapidenied', 'action-notallowed']) {
		const denial = new MediaWikiApiError([{ code, text: 'You are not allowed to read this API.' }]);
		let requests = 0;
		const api = {
			post: () => {
				requests++;
				return Promise.reject(denial);
			},
		} as unknown as MediaWikiApi;
		for (const count of [1, 4, 100]) {
			requests = 0;
			const titles = Array.from({ length: count }, (_, i) => `P${i + 1}`);
			await assert.rejects(fetchRevisionPages(api, titles), (error) => error === denial);
			assert.equal(requests, 1);
		}
	}
});

test('fetchRevisionPages retries an unread continuation remainder without refetching completed pages', async () => {
	const requestedBatches: string[][] = [];
	const partialContinueApi = {
		post: (params: MwApiParams) => {
			const titles = params.titles as string[];
			requestedBatches.push(titles);
			if (titles.length > 1 && titles.includes('A')) {
				if (params.rvcontinue) {
					return Promise.reject(new MediaWikiApiError([{ code: 'permissiondenied', text: 'Cannot continue this batch' }]));
				}
				return Promise.resolve({
					data: {
						query: { pages: [{ title: 'A', revisions: [{ revid: 1, content: 'body:A' }] }] },
						'continue': { rvcontinue: 'next' },
					},
				});
			}
			if (titles.includes('瘟疫公司')) {
				return Promise.reject(new Error('您不被允许查看瘟疫公司。'));
			}
			return Promise.resolve({
				data: {
					query: {
						pages: titles.map((title) => ({ title, revisions: [{ revid: 1, content: `body:${title}` }] })),
					},
				},
			});
		},
	} as unknown as MediaWikiApi;
	const partialPages = await fetchRevisionPages(partialContinueApi, ['A', '瘟疫公司', 'B']);
	assert.deepEqual(partialPages.map((p) => p.title), ['A', 'B']);
	assert.equal(requestedBatches.slice(2).some((batch) => batch.includes('A')), false);

	requestedBatches.length = 0;
	const singleRemainder = await fetchRevisionPages(partialContinueApi, ['A', 'B']);
	assert.deepEqual(singleRemainder.map((p) => p.title), ['A', 'B']);
	assert.deepEqual(requestedBatches.slice(2), [ ['B'] ]);
});

test('NoteTA batches isolate skipped writes, retry only with fresh revisions and summarize at the end', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const events: string[] = [];
	const readAgain: string[] = [];
	const writes: MwApiParams[] = [];
	const names = ['Protected', 'Conflict', 'Conflicts again', 'Talk collision', 'Already fixed', 'Later page'];
	const recognized = '{{NoteTA|G1=Valid|G2=Valid}}';
	const unregistered = '{{NoteTA|G1=Missing}}';
	const page = (title: string, revid: number, content: string) => ({ title, revisions: [{ revid, content }] });
	const initialPages = names.map((title) => page(title, 1, title === 'Talk collision' ? unregistered : recognized));
	let talkExists = false;
	const api = {
		post: (params: MwApiParams) => {
			if (Array.isArray(params.titles)) {
				return Promise.resolve({ data: { query: { pages: initialPages } } });
			}
			const title = String(params.titles);
			readAgain.push(title);
			const revision = title === 'Talk:Talk_collision'
				? talkExists ? page(title, 3, 'Someone created this talk page.') : { title, missing: true }
				: page(title, 2, title === 'Talk collision' ? unregistered : title === 'Already fixed' ? '{{NoteTA|G2=Valid}}' : `${recognized}\nNew text`);
			return Promise.resolve({ data: { query: { pages: [revision] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			events.push(String(params.title));
			assert.equal(warn.mock.callCount(), 0);
			const reject = (code: string) => Promise.reject(new MediaWikiApiError([{ code, text: code }]));
			switch (params.title) {
				case 'Protected':
					return reject('protectedpage');
				case 'Conflict':
					if (params.baserevid === 1) {
						return reject('editconflict');
					}
					break;
				case 'Conflicts again':
				case 'Already fixed':
					return reject('editconflict');
				case 'Talk:Talk_collision':
					if (params.createonly) {
						talkExists = true;
						return reject('articleexists');
					}
					break;
			}
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	const originalCode = process.exitCode;
	await processNoteTABatches(api, names, (input) => processSingleNoteTAPage(api, input, { Valid: [] }, {}, new Set()));
	assert.equal(process.exitCode, originalCode);
	assert.ok(events.includes('Later page'));
	assert.deepEqual(writes.filter(({ title }) => title === 'Conflict').map(({ baserevid, text }) => [baserevid, text]), [
		[1, '{{NoteTA|G2=Valid}}'], [2, '{{NoteTA|G2=Valid}}\nNew text'],
	]);
	assert.deepEqual(writes.filter(({ title }) => title === 'Conflicts again').map(({ baserevid }) => baserevid), [1, 2]);
	assert.deepEqual(writes.filter(({ title }) => title === 'Talk:Talk_collision')
		.map(({ createonly, baserevid, text }) => [createonly, baserevid, text]), [
		[true, undefined, '{{Invalid CGroup|Missing}}'],
		[undefined, 3, '{{Invalid CGroup|Missing}}\nSomeone created this talk page.'],
	]);
	assert.equal(readAgain.filter((title) => title === 'Talk collision').length, 1);
	assert.equal(readAgain.filter((title) => title === 'Already fixed').length, 1);
	assert.equal(writes.filter(({ title }) => title === 'Already fixed').length, 1);
	assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
		'NoteTA 页面处理汇总：跳过 2 页，失败 0 页。',
		'[跳过] Conflicts again：editconflict', '[PROTECTED] Protected 跳过: 页面受保护（protectedpage）: protectedpage',
	]);
});

test('NoteTA hands off only unprocessed pages when the budget expires mid-batch', async () => {
	const requested = ['Already_done', 'Next page', 'Missing page'];
	const seen: string[] = [];
	let reads = 0;
	let inBudget = true;
	const api = {
		post: () => {
			reads++;
			return Promise.resolve({
				data: { query: { pages: ['Already done', 'Next page'].map((title) => ({
					title, revisions: [{ revid: 1, content: 'text' }],
				})) } },
			});
		},
	} as unknown as MediaWikiApi;
	const remaining = await processNoteTABatches(api, requested, (page) => {
		assert(page.title);
		seen.push(page.title);
		inBudget = false;
		return Promise.resolve();
	}, () => inBudget);

	assert.deepEqual(seen, ['Already done']);
	assert.deepEqual(remaining, ['Next page']);
	assert.equal(reads, 1);
});

test('NoteTA preserves a conflicted page for handoff when reloading its revision uses up the budget', async () => {
	const requested = ['Already done', 'Conflict_page'];
	const attempts: string[] = [];
	const reads: string[] = [];
	let inBudget = true;
	const api = {
		post: ({ titles }: MwApiParams) => {
			const initialRead = Array.isArray(titles);
			const names = initialRead ? ['Already done', 'Conflict page'] : [String(titles)];
			reads.push(...names);
			if (!initialRead) {
				inBudget = false;
			}
			return Promise.resolve({ data: { query: { pages: names.map((title) => ({
				title, revisions: [{ revid: initialRead ? 1 : 2, content: 'text' }],
			})) } } });
		},
	} as unknown as MediaWikiApi;
	const remaining = await processNoteTABatches(api, requested, ({ title, revisions }) => {
		attempts.push(`${title}:${revisions?.[0]?.revid}`);
		if (title === 'Conflict page' && revisions?.[0]?.revid === 1) {
			return Promise.reject(new NoteTAWriteError(title, new MediaWikiApiError([{ code: 'editconflict', text: 'editconflict' }])));
		}
		return Promise.resolve();
	}, () => inBudget);

	assert.deepEqual(reads, ['Already done', 'Conflict page', 'Conflict page']);
	assert.deepEqual(attempts, ['Already done:1', 'Conflict page:1']);
	assert.deepEqual(remaining, ['Conflict_page']);
});

test('NoteTA reports failures by actual talk-page title and keeps unknown failures visible to CI', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const seen: string[] = [];
	const api = {
		post: (params: MwApiParams) => Promise.resolve({ data: {
			query: {
				pages: Array.isArray(params.titles)
					? params.titles.map((title) => ({ title, revisions: [{ revid: 1, content: '{{NoteTA|G1=Missing}}' }] }))
					: [{ title: params.titles, missing: true }],
			},
		} }),
		postWithToken: (_token: string, { title }: MwApiParams) => {
			seen.push(String(title));
			const code = title === 'Talk:Blocked' ? 'protectedpage' : 'unknownfailure';
			return Promise.reject(new MediaWikiApiError([{ code, text: code }]));
		},
	} as unknown as MediaWikiApi;
	const { exitCode } = process;
	try {
		await processNoteTABatches(api, ['Blocked', 'Problem'], (input) => processSingleNoteTAPage(api, input, {}, {}, new Set()));
		assert.equal(process.exitCode, 1);
		assert.equal(seen.length, 2);
		assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
			'NoteTA 页面处理汇总：跳过 1 页，失败 1 页。',
			'[PROTECTED] Talk:Blocked 跳过: 页面受保护（protectedpage）: protectedpage', '[失败] Talk:Problem：unknownfailure',
		]);
	} finally {
		process.exitCode = exitCode;
	}
});

test('NoteTA does not treat a global API denial as a skipped page', async () => {
	const denied = new MediaWikiApiError([{ code: 'assertbotfailed', text: 'Bot session lost' }]);
	const api = {
		post: () => Promise.resolve({ data: { query: { pages: [{
			title: 'Article', revisions: [{ revid: 1, content: '{{NoteTA|G1=Valid|G2=Valid}}' }],
		}] } } }),
		postWithToken: () => Promise.reject(denied),
	} as unknown as MediaWikiApi;
	await assert.rejects(
		processNoteTABatches(api, ['Article'], (input) => processSingleNoteTAPage(api, input, { Valid: [] }, {}, new Set())),
		{ cause: denied },
	);
});

test('NoteTA fatal write stops queued pages and guards article and talk writes across batches', { timeout: 1000 }, async () => {
	const articleReady = Promise.withResolvers<void>();
	const talkReady = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const denied = new MediaWikiApiError([{ code: 'assertbotfailed', text: 'Bot session lost' }]);
	const titles = ['Fatal', ...Array.from({ length: 99 }, (_, index) => `First${index}`), 'Delayed article', 'Delayed talk', 'Queued page'];
	const visited: Array<string | undefined> = [];
	const writes: string[] = [];
	const valid = '{{NoteTA|G1=Valid|G2=Valid}}';
	const api = {
		post: (params: MwApiParams) => {
			const value = params.titles;
			if (Array.isArray(value)) {
				const selected = value[0] === 'Fatal' ? ['Fatal'] : ['Delayed article', 'Delayed talk', 'Dummy 1', 'Dummy 2', 'Dummy 3', 'Queued page'];
				const pages = selected.map((title) => ({
					title, revisions: [{ revid: 1, content: title === 'Delayed talk' ? '{{NoteTA|G1=Missing}}' : title.startsWith('Dummy') ? 'Nothing to do.' : valid }],
				}));
				return Promise.resolve({ data: { query: { pages } } });
			}
			assert.equal(value, 'Talk:Delayed_talk');
			talkReady.resolve();
			return resume.promise.then(() => ({ data: { query: { pages: [{ title: value, missing: true }] } } }));
		},
		postWithToken: async (_token: string, { title }: MwApiParams, { signal }: { signal: AbortSignal }) => {
			writes.push(String(title));
			assert.equal(title, 'Fatal');
			assert.equal(signal.aborted, false);
			signal.addEventListener('abort', () => resume.resolve(), { once: true });
			await Promise.all([articleReady.promise, talkReady.promise]);
			throw denied;
		},
	} as unknown as MediaWikiApi;
	await assert.rejects(processNoteTABatches(api, titles, async (input, signal) => {
		visited.push(input.title);
		if (input.title?.startsWith('Dummy')) {
			await resume.promise;
			return;
		}
		await processSingleNoteTAPage(api, input, { Valid: [] }, {}, new Set(), null, undefined, {
			signal,
			validateGroupSnapshot: async () => {
				if (input.title === 'Delayed article') {
					articleReady.resolve();
					await resume.promise;
				}
				return true;
			},
		});
	}), { cause: denied });
	assert.deepEqual(writes, ['Fatal']);
	assert.ok(!visited.includes('Queued page'));
});

test('NoteTA aborts a batch when delete-rights lookup fails globally, without blanking the talk page', async () => {
	const denied = new MediaWikiApiError([{ code: 'readapidenied', text: 'Global read denial' }]);
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.meta === 'userinfo') {
				return Promise.reject(denied);
			}
			const page = Array.isArray(params.titles)
				? { title: 'Resolved', revisions: [{ revid: 1, content: '{{NoteTA|G1=Valid}}' }] }
				: { title: 'Talk:Resolved', revisions: [{ revid: 2, content: '{{Invalid CGroup|Old}}' }] };
			return Promise.resolve({ data: { query: { pages: [page] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;

	await assert.rejects(processNoteTABatches(api, ['Resolved'], (input, signal) => processSingleNoteTAPage(
		api, input, { Valid: [] }, {}, new Set(['Talk:Resolved']), null, undefined, { signal },
	)), { cause: denied, title: 'Talk:Resolved' });
	assert.deepEqual(writes, []);
});

test('Conversion-page source reads batch 500 titles without an extra rights query', async () => {
	const pages = Array.from({ length: 501 }, (_, i) => ({ title: `Module:CGroup/Example${i}`, ns: 828 }));
	const sizes: number[] = [];
	const api = {
		post: (params: MwApiParams) => {
			assert.notEqual(params.meta, 'userinfo');
			const titles = String(params.titles).split('|');
			sizes.push(titles.length);
			return Promise.resolve({ data: { query: { pages: Object.fromEntries(titles.map((title) => [
				title, { title, ns: 828, revisions: [{ revid: 1, content: 'return {}' }] },
			])) } } });
		},
	} as unknown as MediaWikiApi;
	assert.equal(Object.keys((await parseAllConversionPages(api, pages)).rawGroupData).length, 501);
	assert.deepEqual(sizes, [500, 1]);
});

test('NoteTA keeps a failed read batch pending and finishes its readable sibling batch in request order', async (t) => {
	t.mock.method(console, 'error', () => {});
	const unread = Array.from({ length: 100 }, (_, index) => `Unread ${index}`);
	const requested = [...unread, 'Readable_page', 'Missing page'];
	const processed: string[] = [];
	const api = {
		post: ({ titles }: MwApiParams) => {
			assert(Array.isArray(titles));
			return titles.includes(unread[0])
				? Promise.reject(new Error('Temporary read failure'))
				: Promise.resolve({ data: { query: { pages: [
					{ title: 'Readable page', revisions: [{ revid: 1, content: 'text' }] },
				] } } });
		},
	} as unknown as MediaWikiApi;
	const { exitCode } = process;
	try {
		const remaining = await processNoteTABatches(api, requested, (page) => {
			assert(page.title);
			processed.push(page.title);
			return Promise.resolve();
		});
		assert.deepEqual(processed, ['Readable page']);
		assert.deepEqual(remaining, unread);
		assert.equal(process.exitCode, 1);
	} finally {
		process.exitCode = exitCode;
	}
});

test('NoteTA never checks or updates a discussion notice if the subject edit fails', async () => {
	const failure = new MediaWikiApiError([{ code: 'protectedpage', text: 'Protected' }]);
	const writes: MwApiParams[] = [];
	const api = {
		post: () => assert.fail('must not read discussion after a failed subject edit'),
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.reject(failure);
		},
	} as unknown as MediaWikiApi;
	await assert.rejects(processSingleNoteTAPage(api, {
		title: 'Example', revisions: [{ revid: 1, content: '{{NoteTA|G1=Valid|G2=Valid|G3=Missing}}' }],
	}, { Valid: [] }, {}, new Set()), { cause: failure });
	assert.deepEqual(writes.map(({ title }) => title), ['Example']);
});

test('Lua short Items retain false, long-bracket literals, concatenation and optional third arguments', () => {
	const source = `return {
		Item(false, [==[
zh-cn:甲;zh-tw:乙]==]),
		Item(nil, 'zh-cn:丙;' .. 'zh-tw:丁', 'desc'),
		Item('unused', '戊'),
		Item(nil, '己' .. illegal),
		Item(nil, '庚' + other),
	}`;
	assert.deepEqual(parseLuaCGroup(source).rules, ['zh-cn:甲;zh-tw:乙;', 'zh-cn:丙;zh-tw:丁;', '戊']);
});
