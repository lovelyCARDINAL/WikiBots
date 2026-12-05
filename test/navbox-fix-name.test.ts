import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { fixNavboxNames, planNavboxName } from '../tasks/qiuwen/navbox-fix-name.ts';

const calls = new Map([
	['Template:周期表框架', { canonical: 'Template:周期表框架', parameter: ['2'] }],
	['Template:Navbox', { canonical: 'Template:Navbox', parameter: ['name'] }],
	['Template:NavBox', { canonical: 'Template:Navbox', parameter: ['name'] }],
	['Template:US_county_navigation_box', { canonical: 'Template:US_county_navigation_box', parameter: ['template_name'] }],
	['Template:美國縣導航框', { canonical: 'Template:US_county_navigation_box', parameter: ['template_name'] }],
]);

test('updates the field forwarded by a wrapper without touching other fields, spacing or documentation', () => {
	const source = '{{US county navigation box\n| template_name = 富蘭克林縣 (喬治亞州) <!-- 留言 -->\n|name=不要动\n}}<noinclude>{{Navbox|name=别改}}</noinclude>';
	const title = 'Template:富蘭克林縣（喬治亞州）';
	const edit = planNavboxName(source, title, calls);
	assert.deepEqual(edit, {
		text: source.replace('富蘭克林縣 (喬治亞州)', '富蘭克林縣（喬治亞州）'),
		oldName: '富蘭克林縣 (喬治亞州)',
		name: '富蘭克林縣（喬治亞州）',
	});
	assert.equal(planNavboxName(edit.text, title, calls), undefined);
});

test('handles direct Navbox aliases, wrapper aliases and Lua variants', () => {
	for (const [source, field] of [
		['<includeonly>{{NavBox|name=Old}}</includeonly>', 'name'],
		['<onlyinclude>{{美國縣導航框|template_name=Old}}</onlyinclude>', 'template_name'],
		['{{Navbox|navbar=plain|name=Old}}', 'name'],
		['{{#invoke:navbox|groups|name=Old}}', 'name'],
		['{{#invoke:Navbox with columns|navbox|name=Old}}', 'name'],
	]) {
		assert.equal(planNavboxName(source, 'Template:New location', calls)?.text,
			source.replace(`${field}=Old`, `${field}=New location`));
	}
});

test('rewrites only the first supplied fallback parameter, without filling blank or dynamic values', () => {
	const highway = new Map([ ['Template:高速公路', { canonical: 'Template:高速公路', parameter: ['模板名稱', '模板名称'] }] ]);
	const title = 'Template:新道路';
	for (const [source, expected] of [
		['{{高速公路|模板名称=旧名}}', '{{高速公路|模板名称=新道路}}'],
		['{{高速公路|模板名称=后备|模板名稱=旧名 <!-- keep -->}}', '{{高速公路|模板名称=后备|模板名稱=新道路 <!-- keep -->}}'],
		['{{高速公路|模板名稱=新道路|模板名称=旧名}}', undefined],
		['{{高速公路|模板名稱= |模板名称=旧名}}', undefined],
		['{{高速公路|模板名稱={{{title}}}|模板名称=旧名}}', undefined],
		['{{高速公路|模板名稱=甲|模板名稱=乙|模板名称=旧名}}', undefined],
		['{{高速公路|名称=另一条路}}', undefined],
	]) {
		assert.equal(planNavboxName(source!, title, highway)?.text, expected, source);
	}
});

test('skips names equivalent under MediaWiki title normalization', () => {
	assert.equal(planNavboxName('{{Navbox|name=counties_of_Georgia}}', 'Template:Counties of Georgia', calls), undefined);
});

test('skips missing, ambiguous, dynamic, embedded and intentionally disabled calls', () => {
	for (const source of [
		'{{Navbox|title=Title}}',
		'{{Navbox|name=}}',
		'{{Navbox|name=Old|name=Other}}',
		'{{Navbox|name={{{name|Old}}}}}',
		'{{Navbox|name={{PAGENAME}}}}',
		'{{Navbox|name=Old#section}}',
		'{{Other|name=Old}}',
		'{{#invoke:Navbox|other|name=Old}}',
		'{{Navbox|name=Old}}{{Navbox|name=Other}}',
		'{{#if:{{{x|}}}|{{Navbox|name=Old}}}}',
		'<noinclude>{{Navbox|name=Old}}</noinclude>',
		'{{Navbox|border=child|name=Old}}',
		'{{Navbox|child|name=Old}}',
		'{{Navbox|1=subgroup|name=Old}}',
		'{{Navbox|name=Old}}<noinclude>{{nobots}}</noinclude>',
	]) {
		assert.equal(planNavboxName(source, 'Template:New', calls), undefined, source);
	}
	assert.equal(planNavboxName('{{Navbox|name=Old}}', 'Template:New/doc', calls), undefined);
	assert.equal(planNavboxName('{{US county navigation box|template_name=Old}}', 'Template:US county navigation box', calls), undefined);
});

test('repairs positional wrapper names without shifting arguments or consuming an equals sign', () => {
	const source = '{{周期表框架|child| Old <!-- keep --> |next}}';
	const before = planNavboxName(source, 'Template:A=B', calls);
	assert.equal(before?.text, '{{周期表框架|child| A{{=}}B <!-- keep --> |next}}');
	assert.equal(planNavboxName(before.text, 'Template:A=B', calls), undefined);
	assert.equal(planNavboxName('{{周期表框架|Title|2= Old |next}}', 'Template:New', calls), undefined);
	assert.equal(planNavboxName('{{周期表框架|Title|Old|2=Ambiguous}}', 'Template:New', calls), undefined);
	assert.equal(planNavboxName('{{周期表框架|Title|2= Old }}', 'Template:A=B', calls)?.text,
		'{{周期表框架|Title|2= A=B }}');
});

function mockNavboxApi(generator: (params: MwApiParams) => unknown, { changedWrapper = '', changeAfterWrites = 0, retargetAlias = false } = {}) {
	const writes: MwApiParams[] = [];
	const reads: MwApiParams[] = [];
	const wrapperChecks: string[][] = [];
	const wrapperCodes = new Map([
		['Template:US county navigation box', '{{Navbox|name={{{template_name|}}}}}'],
		['Template:National squad', '{{Navbox|name={{{name<noinclude>|{{PAGENAME}}</noinclude>}}}}}'],
		['Template:Crossings navbox', '{{Navbox|name={{{newname|}}}}}'],
		['Template:周期表框架', '{{Navbox|name={{{2|}}}}}'],
		['Template:高速公路', '{{Navbox|name={{{模板名稱|{{{模板名称|高速公路}}}}}}}}'],
	]);
	const api = {
		post: (params: MwApiParams) => {
			if (params.generator === 'transcludedin') {
				reads.push(params);
				return { data: generator(params) };
			}
			const titles = Array.isArray(params.titles) ? params.titles : String(params.titles).split('|');
			if (params.rvprop === 'ids') {
				wrapperChecks.push(titles);
			}
			const from = 'Template:国家队';
			const to = params.rvprop === 'ids' ? 'Template:Unrelated' : 'Template:National squad';
			const followAlias = retargetAlias && params.redirects && titles.includes(from);
			return { data: { query: {
				...followAlias && { redirects: [{ from, to }] },
				pages: titles.map((lookup) => {
					const title = followAlias && lookup === from ? to : lookup;
					return {
						title, pageid: title === 'Template:National squad' ? 5 : 10, ns: 10,
						revisions: [{ revid: 2145 + Number(params.rvprop === 'ids' && title === changedWrapper && writes.length >= changeAfterWrites),
							slots: { main: { content: wrapperCodes.get(title) ?? '' } } }],
					};
				}),
			} } };
		},
		postWithToken: (_type: string, params: MwApiParams) => {
			writes.push(params);
			return { data: { edit: { result: 'Success' } } };
		},
	} as unknown as MediaWikiApi;
	return { api, reads, writes, wrapperChecks };
}

test('paginates candidate reads, deduplicates revisions and guards writes with the revision', async (context) => {
	const candidate = (pageid: number, title: string, content: string) => ({
		pageid, ns: 10, title, revisions: [{ revid: 2145, slots: { main: { contentmodel: 'wikitext', content } } }],
	});
	const franklin = candidate(1, 'Template:Franklin County', '{{US county navigation box|template_name=Old name}}');
	const staleAlias = candidate(2, 'Template:Different', '{{国家队|name=Old name}}');
	const staleMapping = candidate(3, 'Template:River crossing', '{{Crossings navbox|name=Old name|newname=New field}}');
	const onContinuation = candidate(4, 'Template:周期表例', '{{周期表框架|标题|旧名}}');
	const highway = candidate(5, 'Template:新道路', '{{高速公路|模板名称=旧名}}');
	const { api, reads, writes } = mockNavboxApi((params) => {
		if (params.gticontinue === 'next') {
			return { batchcomplete: true, query: { pages: [franklin, onContinuation, highway] } };
		}
		return {
			'continue': { gticontinue: 'next', 'continue': 'gticontinue||' },
			query: { pages: [franklin, staleAlias, staleMapping] },
		};
	});
	const warnings = context.mock.method(console, 'warn', () => {});
	await fixNavboxNames(api);
	assert.equal(reads[0].gtinamespace, 10);
	assert.equal(reads[1].gticontinue, 'next');
	assert.equal(reads[1].titles, reads[0].titles);
	assert.ok(reads.some(({ titles }) => String(titles).includes('Template:US_county_navigation_box')));
	assert.ok(warnings.mock.calls.some(({ arguments: args }) => String(args[0]).includes('Template:国家队')));
	assert.ok(warnings.mock.calls.some(({ arguments: args }) => String(args[0]).includes('当前参数为 newname')));
	assert.deepEqual(writes, [
		{
			action: 'edit',
			title: 'Template:Franklin County',
			text: '{{US county navigation box|template_name=Franklin County}}',
			baserevid: 2145,
			nocreate: true,
			bot: true,
			minor: true,
			watchlist: 'nochange',
			summary: '[Bot] 修复 Navbox 模板名称：Old name → Franklin County',
		},
		{
			action: 'edit',
			title: 'Template:周期表例',
			text: '{{周期表框架|标题|周期表例}}',
			baserevid: 2145,
			nocreate: true,
			bot: true,
			minor: true,
			watchlist: 'nochange',
			summary: '[Bot] 修复 Navbox 模板名称：旧名 → 周期表例',
		},
		{
			action: 'edit',
			title: 'Template:新道路',
			text: '{{高速公路|模板名称=新道路}}',
			baserevid: 2145,
			nocreate: true,
			bot: true,
			minor: true,
			watchlist: 'nochange',
			summary: '[Bot] 修复 Navbox 模板名称：旧名 → 新道路',
		},
	]);
});

test('rechecks only wrappers used by pending edits, batches duplicates, and skips changed sources', async (context) => {
	const warnings = context.mock.method(console, 'warn', () => {});
	const candidate = (pageid: number, title: string, content: string) => ({
		pageid, ns: 10, title, revisions: [{ revid: 2145, slots: { main: { contentmodel: 'wikitext', content } } }],
	});
	const pages = [
		candidate(1, 'Template:新道路', '{{高速公路|模板名称=旧名}}'),
		candidate(2, 'Template:另一道路', '{{高速公路|模板名称=旧名}}'),
		candidate(3, 'Template:Alias caller', '{{国家队|name=Old}}'),
		candidate(4, 'Template:Native', '{{Navbox|name=Old}}'),
		candidate(5, 'Template:Franklin County', '{{US county navigation box|template_name=Franklin County}}'),
	];
	const mock = mockNavboxApi(() => ({ batchcomplete: true, query: { pages } }),
		{ changedWrapper: 'Template:高速公路', retargetAlias: true });
	await fixNavboxNames(mock.api);
	assert.deepEqual(mock.wrapperChecks, [ ['Template:国家队', 'Template:高速公路'] ]);
	assert.deepEqual(mock.writes.map(({ title }) => title), ['Template:Native']);
	for (const name of ['Template:高速公路', 'Template:国家队']) {
		assert.equal(warnings.mock.calls.filter(({ arguments: args }) => String(args[0]).includes(`使用 ${name} 的编辑`)).length, 1);
	}
});

test('rechecks queued edits after earlier writes and skips callers of a wrapper that changed', async (context) => {
	const warnings = context.mock.method(console, 'warn', () => {});
	const pages = Array.from({ length: 11 }, (_, i) => ({
		pageid: i + 1, ns: 10, title: `Template:Caller ${i + 1}`,
		revisions: [{
			revid: 2145,
			slots: { main: {
				contentmodel: 'wikitext',
				content: i === 4 || i === 9 ? '{{Navbox|name=Old}}' : '{{National squad|name=Old}}',
			} },
		}],
	}));
	const mock = mockNavboxApi(() => ({ batchcomplete: true, query: { pages } }),
		{ changedWrapper: 'Template:National squad', changeAfterWrites: 5 });
	await fixNavboxNames(mock.api);
	assert.deepEqual(mock.wrapperChecks, [ ['Template:National squad'], ['Template:National squad'] ]);
	assert.deepEqual(mock.writes.map(({ title }) => title), [1, 2, 3, 4, 5, 10].map((i) => `Template:Caller ${i}`));
	assert.equal(warnings.mock.calls.filter(({ arguments: args }) => String(args[0]).includes('使用 Template:National squad 的编辑')).length, 1);
});

test('repairs callers of a wrapper with a display-only noinclude default', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const mock = mockNavboxApi(() => ({ query: { pages: [{
		pageid: 9, ns: 10, title: 'Template:Squad caller',
		revisions: [{ revid: 222, slots: { main: { contentmodel: 'wikitext', content: '{{National squad|name=Old}}' } } }],
	}] } }));
	await fixNavboxNames(mock.api);
	assert.deepEqual(mock.wrapperChecks, [ ['Template:National squad'] ]);
	assert.deepEqual(mock.writes.map(({ text }) => text), ['{{National squad|name=Squad caller}}']);
});

test('accepts documented empty generator results but rejects incomplete responses', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const valid = mockNavboxApi(() => ({ batchcomplete: true }));
	await fixNavboxNames(valid.api);
	assert.deepEqual(valid.writes, []);
	assert.deepEqual(valid.wrapperChecks, []);
	for (const response of [
		{},
		{ batchcomplete: true, 'continue': { gticontinue: 'next' } },
		{ batchcomplete: true, query: {} },
		{ batchcomplete: true, warnings: { query: 'Incomplete' } },
	]) {
		const invalid = mockNavboxApi(() => response);
		await assert.rejects(fixNavboxNames(invalid.api), /未返回完整/);
		assert.deepEqual(invalid.writes, []);
	}
});
