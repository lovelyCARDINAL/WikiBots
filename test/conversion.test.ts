import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveGroupRules } from '../src/utils/conversion/collect.ts';
import {
	normalizeConversionRule,
	parseLuaCGroup,
	parseZhConversionPhp,
	processNoteTAArticle,
	updateInvalidCGroupTalkPage,
	type SystemConversionIndex,
} from '../src/utils/conversion/index.ts';

test('normalizeConversionRule handles bidirectional, unidirectional, single-term, and excludes zh-sg/zh-mo/zh-my', () => {
	const bidir = normalizeConversionRule('zh-tw:測試; zh-cn:测试; zh-sg:测试SG; zh-mo:測試MO; zh-my:测试MY;');
	assert.deepEqual({ ...bidir?.map }, { 'zh-cn': '测试', 'zh-tw': '測試' });
	assert.equal(bidir?.normalized, 'zh-cn:测试;zh-tw:測試;');
	assert.equal(bidir?.unidirectional, false);
	assert.equal(bidir?.singleTerm, null);

	const uni = normalizeConversionRule('foo=>zh-tw:bar; zh-cn:baz=>zh-hk:qux');
	assert.equal(uni?.unidirectional, true);
	assert.equal(uni?.normalized, 'foo=>zh-tw:bar;zh-cn:baz=>zh-hk:qux;');
	assert.deepEqual(uni?.terms.sort(), ['bar', 'baz', 'foo', 'qux']);

	const single = normalizeConversionRule('反重力');
	assert.equal(single?.singleTerm, '反重力');
	assert.equal(single?.normalized, '反重力');
	assert.deepEqual(single?.terms, ['反重力']);

	assert.equal(normalizeConversionRule('zh-cn:测试; zh-sg:测试SG'), null);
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

test('processNoteTAArticle rewrites redirected group, recognizes NoteTA redirects, and strips safe inline conversions', () => {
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
		'{{NoteTA-lite|G1=OldACG|1=zh-tw:軟體;zh-cn:软件}}',
		'这是-{zh-hans:测试;zh-hant:測試}-文本。',
		'这里有-{zh-hans:里;zh-hant:里}-危险。',
		'-{T|zh-hans:测试;zh-hant:測試}-',
		'-{R|测试}-',
	].join('\n');

	const res = processNoteTAArticle(input, {
		groupRules,
		groupAlias,
		noteTATemplates: ['Template:NoteTA', 'Template:NoteTA-lite'],
		systemConversion,
	});

	assert.equal(res.changed, true);
	assert.match(res.content, /\{\{NoteTA-lite\|G1=ACG\}\}/);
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
});
