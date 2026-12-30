import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { planWrapperRegistry, updateNavboxWrappers } from '../tasks/qiuwen/internal/update-navbox-wrappers.ts';
import { inspectNavboxWrapper, isNavboxNameParameter, type NavboxWrapperEvidence } from '../tasks/qiuwen/lib/navbox.ts';

test('detects direct Navbox forwarding and preserves fallback order outside noinclude markup', () => {
	for (const [source, parameter] of [
		['{{Navbox|name= {{{template_name|<noinclude>Example</noinclude>}}} }}', ['template_name'] ],
		['{{#invoke:Navbox|navbox|name={{{page|}}}}}', ['page'] ],
		['{{Navbox with columns|name={{{article}}}}}', ['article'] ],
		['{{#invoke:navbox with columns|navbox|name={{{article}}}}}', ['article'] ],
		['{{#invoke:navbox|groups|name={{{heading}}}}}', ['heading'] ],
		['{{Navbox|name={{{name<noinclude>|{{PAGENAME}}</noinclude>}}}}}', ['name'] ],
		['{{Navbox|name={{{na<NOINCLUDE>ignored</NOINCLUDE>me}}}}}', ['name'] ],
		['{{Navbox|name=<noinclude>view only</noinclude>{{{name}}}}}', ['name'] ],
		['{{Navbox|name={{{first<noinclude>hidden</noinclude>|<noinclude>view</noinclude>{{{second|}}}}}}}}', ['first', 'second'] ],
		['{{Navbox|name={{{模板名稱| {{{模板名称|高速公路}}} <!-- alias --> }}}}}', ['模板名稱', '模板名称'] ],
		['{{Navbox|name={{{first|{{{second|{{{third|}}}}}}}}}}}', ['first', 'second', 'third'] ],
		['{{Navbox|name={{{first|prefix {{{second|}}}}}}}}', ['first'] ],
	] as const) {
		assert.deepEqual(inspectNavboxWrapper(source), { kind: 'wrapper', parameter }, source);
	}
	assert.deepEqual(inspectNavboxWrapper('{{Navbox alias|name={{{name}}}}}', () => 'Template:Navbox'), { kind: 'wrapper', parameter: ['name'] });
});

test('accepts only nonempty ordered arrays of distinct literal parameter names', () => {
	for (const [value, expected] of [
		[ [], false],
		[ ['name', 'name'], false],
		[ ['name', 2], false],
		[ ['name', ' '], false],
		[ ['name', '{{foo}}'], false],
		['name', false],
		[ ['name'], true],
		[ ['模板名稱', '模板名称'], true],
	] as const) {
		assert.equal(isNavboxNameParameter(value), expected, JSON.stringify(value));
	}
});

test('extends only compatible single-key entries and preserves manually set order', () => {
	const result: NavboxWrapperEvidence = { kind: 'wrapper', parameter: ['模板名稱', '模板名称'] };
	const plan = planWrapperRegistry(
		{ 'Template:Motorway': ['模板名稱'], 'Template:Already migrated': ['模板名稱'], 'Template:Manual': ['模板名称', '模板名稱'] },
		new Map([ ['Template:Motorway', result], ['Template:Already migrated', result], ['Template:Manual', result] ]),
		new Map([ ['Template:New', result] ]),
	);
	assert.deepEqual(plan.expanded, ['Template:Motorway', 'Template:Already migrated']);
	assert.deepEqual(plan.review, ['Template:Manual']);
	assert.deepEqual(plan.next, {
		'Template:Already migrated': ['模板名稱', '模板名称'],
		'Template:Motorway': ['模板名稱', '模板名称'],
		'Template:Manual': ['模板名称', '模板名稱'],
		'Template:New': ['模板名稱', '模板名称'],
	});
});

test('ignores documentation and does not infer direct forwarding from ambiguous calls', () => {
	assert.deepEqual(inspectNavboxWrapper('ordinary text<noinclude>{{Navbox|name={{{name}}}}}</noinclude>'), { kind: 'not-wrapper' });
	for (const source of [
		'{{Navbox|name={{{<noinclude>name</noinclude>}}}}}',
		'{{Navbox|name={{{na<includeonly>m</includeonly>e}}}}}',
		'{{Navbox|name={{{na{{x}}me}}}}}',
		'{{Navbox|name={{{name|{{{name|x}}}}}}}}',
		'{{Navbox|name=高速公路}}',
		'{{Unknown wrapper|name={{{name}}}}}',
		'{{#invoke:Navbox|other|name={{{name}}}}}',
		'{{Navbox',
		'{{Navbox|name=prefix {{{name}}}}}',
		'{{Navbox|name={{{a}}}|name={{{b}}}}}',
		'{{#if:{{{page|}}}|{{Navbox|name={{{page}}}}}}}',
		'{{{{{wrapper}}}|name={{{name}}}}}',
	]) {
		assert.deepEqual(inspectNavboxWrapper(source), { kind: 'unknown' }, source);
	}
});

test('search never deletes; existing entries require independent proof and manual mappings stay intact', () => {
	const wrapper = { kind: 'wrapper', parameter: ['template_name'] } as const;
	const no = { kind: 'not-wrapper' } as const;
	const plan = planWrapperRegistry(
		{ 'Template:Manual': ['alias'], 'Template:Unindexed': ['name'], 'Template:No longer wrapper': ['name'] },
		new Map<string, ReturnType<typeof inspectNavboxWrapper>>([ ['Template:Manual', wrapper], ['Template:No longer wrapper', no] ]),
		new Map<string, ReturnType<typeof inspectNavboxWrapper>>([ ['Template:Unindexed', no], ['Template:New', wrapper] ]),
	);
	assert.deepEqual(plan.next, { 'Template:Manual': ['alias'], 'Template:New': ['template_name'], 'Template:Unindexed': ['name'] });
	assert.deepEqual(plan.added, ['Template:New']);
	assert.deepEqual(plan.removed, ['Template:No longer wrapper']);
	assert.deepEqual(plan.review, ['Template:Manual', 'Template:Unindexed']);
});

function mockSync({
	concurrentEdit = false,
	changedTemplate = '',
	changedAfterWikiEdit = '',
	singleKeyHighway = false,
	invalidString = false,
	concurrentAfterWrite = false,
	concurrentAfterWikiEdit = false,
	failWrite = false,
	protectedConfig = false,
	targetTitle = '',
	fragment = '',
	retargetOnRead = 0,
} = {}) {
	const title = 'User:星海/Bot/navboxWrappers.json';
	const wikiWrites: MwApiParams[] = [];
	const githubWrites: Array<{ path: string; sha?: string; content: string }> = [];
	let sourceText = JSON.stringify({
		'Template:Manual': invalidString ? 'custom' : ['custom'],
		'Template:Not a wrapper': ['name'],
		...singleKeyHighway && { 'Template:高速公路': ['模板名稱'] },
	});
	let configRevision = 10;
	let configReads = 0;
	const searchRequests: string[] = [];
	const sourceChecks: string[][] = [];
	const searchFilters = [
		'hastemplate:"Navbox"',
		'hastemplate:"Navbox with columns"',
		'hastemplate:"Navbox with collapsible groups"',
		'insource:"invoke" insource:/[Ii][Nn][Vv][Oo][Kk][Ee] *: *[Nn]avbox/',
	];
	const dataPages = new Map([
		['Template:Manual', { pageid: 1, content: '{{Undecided wrapper}}' }],
		['Template:Not a wrapper', { pageid: 2, content: 'Text only' }],
		['Template:New', { pageid: 3, content: '{{#invoke:navbox|groups|name={{{page|}}}}}' }],
		['Template:False positive', { pageid: 4, content: '{{Infobox|name={{{name|}}}}}' }],
		['Template:高速公路', { pageid: 5, content: '{{Navbox|name={{{模板名稱|{{{模板名称|高速公路}}}}}}}}' }],
	]);
	const api = {
		post(params: MwApiParams) {
			if (params.titles === title) {
				assert.equal(params.redirects, true);
				configReads++;
				if (concurrentEdit && configReads === 2 || concurrentAfterWikiEdit && configReads === 3) {
					configRevision++;
				}
				const replaced = retargetOnRead > 0 && configReads >= retargetOnRead;
				const resolvedTitle = replaced ? 'User:Other/navboxWrappers.json' : targetTitle || title;
				return Promise.resolve({ data: { query: {
					...resolvedTitle !== title && { redirects: [{ from: title, to: resolvedTitle, ...fragment && { tofragment: fragment } }] },
					pages: [{
						title: resolvedTitle, pageid: replaced ? 121 : 120,
						revisions: [{ revid: configRevision, slots: { main: { content: sourceText, contentmodel: 'json' } } }],
					}],
				} } });
			}
			if (params.list === 'search') {
				assert.equal(params.srnamespace, 10);
				assert.equal(params.errorformat, 'raw');
				assert.equal(params.srlimit, 50);
				const search = String(params.srsearch);
				const index = searchFilters.findIndex((filter) => search === `${filter} insource:/name *= *[{][{][{]/`);
				assert.notEqual(index, -1, search);
				searchRequests.push(search);
				// Return the wrapper only from the direct-Lua search to check
				// that discovery actually uses all supported filters.
				const titles = index === 3 ? ['Template:New'] : index === 0 ? ['Template:False positive'] : [];
				return Promise.resolve({ data: { query: { search: titles.map((title) => ({ title })) } } });
			}
			if (params.action === 'parse') {
				assert.equal(params.contentmodel, 'wikitext');
				const text = String(params.text);
				return Promise.resolve({ data: { parse: { text: params.variant === 'zh-hant'
					? text.replace('New alias</span>', 'New variant</span>') : text } } });
			}
			assert.ok(Array.isArray(params.titles));
			const titles = params.titles as string[];
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: titles.map((title) => ({
					title, ns: 10, redirects: title === 'Template:New' ? [{ title: 'Template:New alias' }] : [],
				})) } } });
			}
			if (params.prop === 'revisions') {
				assert.equal(params.rvprop, titles.includes('Template:Manual') ? 'ids|content' : 'ids');
				assert.equal(params.rvslots, 'main');
				assert.equal(params.redirects, true);
				assert.equal(params.converttitles, true);
				if (params.rvprop === 'ids') {
					sourceChecks.push(titles);
				}
			} else {
				assert.equal(params.prop, 'info');
			}
			const redirects = titles.includes('Template:New variant') ? [{ from: 'Template:New variant', to: 'Template:New' }] : [];
			const pages = titles.map((title) => title === 'Template:New variant' ? 'Template:New' : title).map((title) => {
				const entry = dataPages.get(title);
				return entry ? {
					title, ns: 10, pageid: entry.pageid,
					...params.prop === 'revisions' && { revisions: [{
						revid: entry.pageid * 100 + Number(params.rvprop === 'ids' && (title === changedTemplate || wikiWrites.length > 0 && title === changedAfterWikiEdit)),
						...params.rvprop === 'ids|content' && { slots: { main: { content: entry.content } } },
					}] },
				} : { title, ns: 10, missing: true };
			});
			return Promise.resolve({ data: { query: { pages, redirects } } });
		},
		postWithToken(token: string, params: MwApiParams) {
			assert.equal(token, 'csrf');
			assert.equal(params.title, undefined);
			assert.equal(params.pageid, 120);
			assert.equal(params.redirects, undefined);
			assert.equal(params.baserevid, configRevision);
			assert.equal(params.nocreate, true);
			if (protectedConfig) {
				return Promise.resolve({ data: { errors: [{ code: 'protectedpage', text: 'Page is protected' }] } });
			}
			sourceText = String(params.text);
			configRevision++;
			wikiWrites.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success', newrevid: configRevision } } });
		},
	} as unknown as MediaWikiApi;
	return {
		api, wikiWrites, githubWrites, searchRequests, sourceChecks,
		read: () => Promise.resolve({ content: githubWrites.at(-1)?.content ?? '', sha: 'initial-sha' }),
		write(path: string, options: { sha?: string; content: string }) {
			if (failWrite) {
				return Promise.reject(new Error('GitHub denied the write'));
			}
			githubWrites.push({ path, sha: options.sha, content: options.content });
			if (concurrentAfterWrite) {
				configRevision++;
			}
			return Promise.resolve();
		},
	};
}

test('updates only the JSON registry with its base revision and publishes verified aliases to GitHub', async () => {
	const mock = mockSync();
	await updateNavboxWrappers(mock.api, mock);
	assert.equal(new Set(mock.searchRequests).size, 4);
	assert.deepEqual(mock.sourceChecks, [ ['Template:New', 'Template:Not a wrapper'], ['Template:New', 'Template:Not a wrapper'] ]);
	assert.equal(mock.wikiWrites.length, 1);
	assert.deepEqual(JSON.parse(String(mock.wikiWrites[0].text)), { 'Template:Manual': ['custom'], 'Template:New': ['page'] });
	assert.deepEqual(mock.githubWrites.map(({ path, sha, content }) => [path, sha, JSON.parse(content)]), [
		['data/qiuwen/navboxWrappers.json', 'initial-sha', {
			sourceRevision: 11,
			wrappers: {
				'Template:Manual': { parameter: ['custom'], redirects: [], variants: [] },
				'Template:New': { parameter: ['page'], redirects: ['Template:New alias'], variants: ['Template:New variant'] },
			},
		}],
	]);
});

test('does not write either destination when the registry supplies a string instead of an array', async () => {
	const mock = mockSync({ invalidString: true });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /无效或重复的包装模板配置/);
	assert.deepEqual(mock.searchRequests, []);
	assert.deepEqual(mock.wikiWrites, []);
	assert.deepEqual(mock.githubWrites, []);
});

test('does not rewrite either destination once the ordered arrays are synchronized', async () => {
	const mock = mockSync();
	await updateNavboxWrappers(mock.api, mock);
	await updateNavboxWrappers(mock.api, mock);
	assert.equal(mock.wikiWrites.length, 1);
	assert.equal(mock.githubWrites.length, 1);
});

test('revalidates a single-key chain expansion and publishes its priority in both JSON outputs', async () => {
	const mock = mockSync({ singleKeyHighway: true });
	await updateNavboxWrappers(mock.api, mock);
	assert.ok(mock.sourceChecks.flat().includes('Template:高速公路'));
	assert.deepEqual(JSON.parse(String(mock.wikiWrites[0].text))['Template:高速公路'], ['模板名稱', '模板名称']);
	assert.deepEqual(JSON.parse(mock.githubWrites[0].content).wrappers['Template:高速公路'].parameter, ['模板名稱', '模板名称']);

	const changed = mockSync({ singleKeyHighway: true, changedTemplate: 'Template:高速公路' });
	await assert.rejects(updateNavboxWrappers(changed.api, changed), /扫描期间已变化/);
	assert.deepEqual(changed.wikiWrites, []);
	assert.deepEqual(changed.githubWrites, []);
});

test('does not touch either destination if the manually editable registry changed during discovery', async () => {
	const mock = mockSync({ concurrentEdit: true });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /人工编辑/);
	assert.deepEqual(mock.wikiWrites, []);
	assert.deepEqual(mock.githubWrites, []);
});

test('aborts without writes when either addition or removal evidence goes stale', async () => {
	for (const changedTemplate of ['Template:New', 'Template:Not a wrapper']) {
		const mock = mockSync({ changedTemplate });
		await assert.rejects(updateNavboxWrappers(mock.api, mock), /在扫描期间已变化/);
		assert.deepEqual(mock.wikiWrites, []);
		assert.deepEqual(mock.githubWrites, []);
	}
});

test('does not publish if the registry revision changed after the wiki edit, even with identical content', async () => {
	const mock = mockSync({ concurrentAfterWikiEdit: true });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /停止发布/);
	assert.equal(mock.wikiWrites.length, 1);
	assert.deepEqual(mock.githubWrites, []);
});

test('does not publish when a changed source goes stale after writing the wiki registry', async () => {
	const mock = mockSync({ singleKeyHighway: true, changedAfterWikiEdit: 'Template:高速公路' });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /高速公路.*发布 GitHub 索引已停止/);
	assert.equal(mock.wikiWrites.length, 1);
	assert.equal(mock.sourceChecks.length, 2);
	assert.deepEqual(mock.githubWrites, []);
});

test('reports a GitHub write failure without rolling back the wiki change', async () => {
	const mock = mockSync({ failWrite: true });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /发布 GitHub 索引失败.*重新运行/);
	assert.equal(mock.wikiWrites.length, 1);
	assert.deepEqual(mock.githubWrites, []);
});

test('reports a wiki edit racing with GitHub publishing', async () => {
	const mock = mockSync({ concurrentAfterWrite: true });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /索引可能已落后/);
	assert.equal(mock.wikiWrites.length, 1);
	assert.equal(mock.githubWrites.length, 1);
});

test('follows the configured alias and writes only to the resolved JSON page ID', async () => {
	const mock = mockSync({ targetTitle: 'User:Hoshimi-bot/navboxWrappers.json' });
	await updateNavboxWrappers(mock.api, mock);
	assert.equal(mock.wikiWrites[0]?.pageid, 120);
	assert.equal(mock.githubWrites.length, 1);
});

test('does not write to a section redirect', async () => {
	const mock = mockSync({ targetTitle: 'User:Hoshimi-bot/navboxWrappers.json', fragment: 'section' });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /JSON 整页/);
	assert.deepEqual(mock.wikiWrites, []);
	assert.deepEqual(mock.githubWrites, []);
});

test('stops when the config is retargeted, even if the revision number has not changed in the response', async () => {
	for (const retargetOnRead of [2, 3]) {
		const mock = mockSync({ targetTitle: 'User:Hoshimi-bot/navboxWrappers.json', retargetOnRead });
		await assert.rejects(updateNavboxWrappers(mock.api, mock), /在扫描期间已被修改|停止发布/);
		assert.equal(mock.wikiWrites.length, retargetOnRead - 2);
		assert.deepEqual(mock.githubWrites, []);
	}
});

test('protected registry skips publishing the dependent GitHub index', async (t) => {
	const { exitCode } = process;
	t.after(() => { process.exitCode = exitCode; });
	process.exitCode = undefined;
	const warnings = t.mock.method(console, 'warn', () => {});
	const mock = mockSync({ protectedConfig: true });
	await updateNavboxWrappers(mock.api, mock);
	assert.equal(process.exitCode, 1);
	assert.ok(warnings.mock.calls.some(({ arguments: args }) => String(args[0]).includes('protectedpage')));
	assert.deepEqual(mock.githubWrites, []);
	assert.equal(mock.sourceChecks.length, 1);
});
