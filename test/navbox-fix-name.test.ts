import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { readRedirects, resolveTitles } from '#qiuwen/lib/navbox.ts';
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

test('leaves correct, ambiguous, or ineligible Navbox callers unchanged', () => {
	for (const [source, title] of [
		['{{Navbox|name=counties_of_Georgia}}', 'Template:Counties of Georgia'],
		['{{Navbox|title=Title}}', 'Template:New'],
		['{{Navbox|name=}}', 'Template:New'],
		['{{Navbox|name=Old|name=Other}}', 'Template:New'],
		['{{Navbox|name={{{name|Old}}}}}', 'Template:New'],
		['{{Navbox|name={{PAGENAME}}}}', 'Template:New'],
		['{{Navbox|name=Old#section}}', 'Template:New'],
		['{{Other|name=Old}}', 'Template:New'],
		['{{#invoke:Navbox|other|name=Old}}', 'Template:New'],
		['{{Navbox|name=Old}}{{Navbox|name=Other}}', 'Template:New'],
		['{{#if:{{{x|}}}|{{Navbox|name=Old}}}}', 'Template:New'],
		['<noinclude>{{Navbox|name=Old}}</noinclude>', 'Template:New'],
		['{{Navbox|border=child|name=Old}}', 'Template:New'],
		['{{Navbox|child|name=Old}}', 'Template:New'],
		['{{Navbox|1=subgroup|name=Old}}', 'Template:New'],
		['{{Navbox|name=Old}}<noinclude>{{nobots}}</noinclude>', 'Template:New'],
		['{{Navbox|name=Old}}', 'Template:New/doc'],
		['{{US county navigation box|template_name=Old}}', 'Template:US county navigation box'],
	] as const) {
		assert.equal(planNavboxName(source, title, calls), undefined, `${title}: ${source}`);
	}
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

function mockNavboxApi(generator: (params: MwApiParams) => unknown,
	latestRevisions?: (params: MwApiParams) => unknown) {
	const writes: MwApiParams[] = [];
	const reads: MwApiParams[] = [];
	const wrapperChecks: string[][] = [];
	let activeWrites = 0;
	let maxActiveWrites = 0;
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
			if (params.pageids) {
				assert.ok(latestRevisions);
				return { data: latestRevisions(params) };
			}
			const titles = Array.isArray(params.titles) ? params.titles : String(params.titles).split('|');
			if (params.rvprop === 'ids') {
				wrapperChecks.push(titles);
			}
			return { data: { query: {
				pages: titles.map((title) => ({
					title, pageid: title === 'Template:National squad' ? 5 : 10, ns: 10,
					revisions: [{ revid: 2145, slots: { main: { content: wrapperCodes.get(title) ?? '' } } }],
				})),
			} } };
		},
		postWithToken: async (_type: string, params: MwApiParams) => {
			maxActiveWrites = Math.max(maxActiveWrites, ++activeWrites);
			writes.push(params);
			await setImmediate();
			activeWrites--;
			return { data: { edit: { result: 'Success' } } };
		},
	} as unknown as MediaWikiApi;
	return { api, reads, writes, wrapperChecks, get maxActiveWrites() { return maxActiveWrites; } };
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

test('edits callers in order without requerying wrappers and guards the edited revisions', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const pages = Array.from({ length: 6 }, (_, i) => ({
		pageid: i + 1, ns: 10, title: `Template:Caller ${i + 1}`,
		revisions: [{
			revid: 2145 + i,
			slots: { main: {
				contentmodel: 'wikitext',
				content: i === 4 ? '{{Navbox|name=Old}}' : '{{National squad|name=Old}}',
			} },
		}],
	}));
	const mock = mockNavboxApi(() => ({ batchcomplete: true, query: { pages } }));
	await fixNavboxNames(mock.api);
	assert.deepEqual(mock.wrapperChecks, []);
	assert.equal(mock.maxActiveWrites, 1);
	assert.deepEqual(mock.writes.map(({ title, baserevid }) => ({ title, baserevid })),
		pages.map(({ title, revisions }) => ({ title, baserevid: revisions[0].revid })));
});

test('repairs callers of a wrapper with a display-only noinclude default', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const mock = mockNavboxApi(() => ({ query: { pages: [{
		pageid: 9, ns: 10, title: 'Template:Squad caller',
		revisions: [{ revid: 222, slots: { main: { contentmodel: 'wikitext', content: '{{National squad|name=Old}}' } } }],
	}] } }));
	await fixNavboxNames(mock.api);
	assert.deepEqual(mock.wrapperChecks, []);
	assert.deepEqual(mock.writes.map(({ text }) => text), ['{{National squad|name=Squad caller}}']);
});

test('accepts documented empty generator results but rejects incomplete responses', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const valid = mockNavboxApi(() => ({ batchcomplete: true }));
	await fixNavboxNames(valid.api);
	await fixNavboxNames(valid.api, { canStart: () => true });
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
		await assert.rejects(fixNavboxNames(invalid.api, { canStart: () => true }), /未返回完整/);
		assert.deepEqual(invalid.writes, []);
	}
});

test('Qiuwen keeps candidates already returned when discovery expires on a continued response', async () => {
	const outputs: string[] = [];
	let budget = true;
	const mock = mockNavboxApi(() => {
		budget = false;
		return {
			'continue': { gticontinue: 'next' },
			query: { pages: [{ pageid: 7, ns: 10 }, { pageid: 5, ns: 10 }, { pageid: 9, ns: 10, redirect: true }] },
		};
	});
	await fixNavboxNames(mock.api, {
		canStart: () => budget,
		emit: (pending) => {
			outputs.push(pending);
			return Promise.resolve();
		},
	});
	assert.equal(mock.reads.length, 1);
	assert.deepEqual(mock.writes, []);
	assert.deepEqual(outputs, ['[5,7]']);
});

test('resumes using latest revisions without rediscovering candidates', async (context) => {
	context.mock.method(console, 'warn', () => {});
	const pages = [5, 7].map((pageid) => ({
		pageid, ns: 10, title: `Template:Caller ${pageid}`,
		revisions: [{ revid: 2100 + pageid, slots: { main: { contentmodel: 'wikitext', content: '{{Navbox|name=Old}}' } } }],
	}));
	const mock = mockNavboxApi(() => assert.fail('Unexpected discovery'), (params) => {
		assert.deepEqual(params.pageids, ['5', '7']);
		assert.equal(params.prop, 'info|revisions');
		assert.equal(params.rvprop, 'ids|contentmodel|content');
		return { query: { pages } };
	});
	await fixNavboxNames(mock.api, { pending: [5, 7], canStart: () => true });
	assert.deepEqual(mock.writes.map(({ title, baserevid }) => ({ title, baserevid })), [
		{ title: 'Template:Caller 5', baserevid: 2105 },
		{ title: 'Template:Caller 7', baserevid: 2107 },
	]);
	assert.equal(mock.maxActiveWrites, 1);
});

test('Source lookup batches 500 Qiuwen titles and retains redirects and revisions across continuation', async () => {
	const titles = Array.from({ length: 500 }, (_, i) => `Template:${i}`);
	const requests: number[] = [];
	const target = { title: 'Template:Canonical', ns: 10, pageid: 123 };
	const mock = {
		post: (params: MwApiParams) => {
			assert.notEqual(params.meta, 'userinfo');
			assert.ok(Array.isArray(params.titles));
			requests.push(params.titles.length);
			return params.rvcontinue ? { data: { query: { pages: [{
				...target, revisions: [{ revid: 456, slots: { main: { content: 'source' } } }],
			}] } } } : {
				data: {
					'continue': { 'continue': '||', rvcontinue: 'next' },
					query: { redirects: [{ from: titles[0], to: target.title }], pages: [target] },
				},
			};
		},
	};
	const api = { post: (params: MwApiParams) => Promise.resolve(mock.post(params)) } as unknown as MediaWikiApi;
	const pages = await resolveTitles(api, titles, 'content');
	assert.equal(pages.get(titles[0])?.revisions?.[0].slots?.main?.content, 'source');
	assert.deepEqual(requests, [500, 500]);
});

test('title resolution rejects cycles, fragment redirects and non-template targets', async () => {
	const page = { title: 'Template:Good', ns: 10, pageid: 7 };
	const api = {
		post: () => Promise.resolve({ data: { query: {
			redirects: [
				{ from: 'Template:Alias', to: 'Template:Good' },
				{ from: 'Template:A', to: 'Template:B' },
				{ from: 'Template:B', to: 'Template:A' },
				{ from: 'Template:Section', to: 'Template:Good', tofragment: 'X' },
				{ from: 'Template:Other', to: 'Other' },
			],
			pages: [page, { title: 'Other', ns: 0, pageid: 8 }],
		} } }),
	} as unknown as MediaWikiApi;
	const titles = ['Template:A', 'Template:Alias', 'Template:Section', 'Template:Other'];
	assert.deepEqual([...await resolveTitles(api, titles)], [ ['Template:Alias', page] ]);
});

test('redirect discovery traverses each valid alias layer exactly once', async () => {
	const queries: string[][] = [];
	const api = {
		post: (params: MwApiParams) => {
			const titles = params.titles as string[];
			queries.push(titles);
			const redirects = titles[0] === 'Template:Root'
				? [{ title: 'Template:A' }, { title: 'Template:Section', fragment: 'X' }, { title: 'Other' }]
				: titles[0] === 'Template:A'
					? [{ title: 'Template:B' }, { title: 'Template:Root' }]
					: [{ title: 'Template:A' }];
			return Promise.resolve({ data: { query: { pages: [{ redirects }] } } });
		},
	} as unknown as MediaWikiApi;
	const result = await readRedirects(api, ['Template:Root']);
	assert.deepEqual([...result.get('Template:Root')!], ['Template:A', 'Template:B']);
	assert.deepEqual(queries, [ ['Template:Root'], ['Template:A'], ['Template:B'] ]);
});
