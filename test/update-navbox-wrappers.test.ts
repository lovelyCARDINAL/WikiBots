import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { inspectNavboxWrapper, planWrapperRegistry, updateNavboxWrappers } from '../tasks/qiuwen/internal/update-navbox-wrappers.ts';

test('detects a single direct forwarding argument for Navbox and Lua', () => {
	assert.deepEqual(inspectNavboxWrapper('{{Navbox|name= {{{template_name|<noinclude>Example</noinclude>}}} }}'), { kind: 'wrapper', parameter: 'template_name' });
	assert.deepEqual(inspectNavboxWrapper('{{#invoke:Navbox|navbox|name={{{page|}}}}}'), { kind: 'wrapper', parameter: 'page' });
	assert.deepEqual(inspectNavboxWrapper('{{Navbox alias|name={{{name}}}}}', () => 'Template:Navbox'), { kind: 'wrapper', parameter: 'name' });
});

test('ignores documentation and does not infer direct forwarding from ambiguous calls', () => {
	assert.deepEqual(inspectNavboxWrapper('ordinary text<noinclude>{{Navbox|name={{{name}}}}}</noinclude>'), { kind: 'not-wrapper' });
	for (const source of [
		'{{Unknown wrapper|name={{{name}}}}}',
		'{{Navbox',
		'{{Navbox|name=prefix {{{name}}}}}',
		'{{Navbox|name={{{a}}}|name={{{b}}}}}',
		'{{#if:{{{page|}}}|{{Navbox|name={{{page}}}}}}}',
		'{{{{{wrapper}}}|name={{{name}}}}}',
	]) {
		assert.deepEqual(inspectNavboxWrapper(source), { kind: 'unknown' });
	}
});

test('search never deletes; existing entries require independent proof and manual mappings stay intact', () => {
	const wrapper = { kind: 'wrapper', parameter: 'template_name' } as const;
	const no = { kind: 'not-wrapper' } as const;
	const plan = planWrapperRegistry(
		{ 'Template:Manual': 'alias', 'Template:Unindexed': 'name', 'Template:No longer wrapper': 'name' },
		new Map<string, ReturnType<typeof inspectNavboxWrapper>>([ ['Template:Manual', wrapper], ['Template:No longer wrapper', no] ]),
		new Map<string, ReturnType<typeof inspectNavboxWrapper>>([ ['Template:Unindexed', no], ['Template:New', wrapper] ]),
	);
	assert.deepEqual(plan.next, { 'Template:Manual': 'alias', 'Template:New': 'template_name', 'Template:Unindexed': 'name' });
	assert.deepEqual(plan.added, ['Template:New']);
	assert.deepEqual(plan.removed, ['Template:No longer wrapper']);
	assert.deepEqual(plan.review, ['Template:Manual', 'Template:Unindexed']);
});

function mockSync({ concurrentEdit = false } = {}) {
	const title = 'User:星海/Bot/navboxWrappers.json';
	const wikiWrites: MwApiParams[] = [];
	const githubWrites: Array<{ path: string; sha?: string; content: string }> = [];
	let sourceText = JSON.stringify({ 'Template:Manual': 'custom', 'Template:Not a wrapper': 'name' });
	let configRevision = 10;
	let configReads = 0;
	const dataPages = new Map([
		['Template:Manual', { pageid: 1, content: '{{Undecided wrapper}}' }],
		['Template:Not a wrapper', { pageid: 2, content: 'Text only' }],
		['Template:New', { pageid: 3, content: '{{Navbox|name={{{page|}}}}}' }],
		['Template:False positive', { pageid: 4, content: '{{Infobox|name={{{name|}}}}}' }],
	]);
	const api = {
		post(params: MwApiParams) {
			if (params.titles === title) {
				configReads++;
				if (concurrentEdit && configReads === 2) {
					configRevision++;
				}
				return Promise.resolve({ data: { query: { pages: [{ title, revisions: [{ revid: configRevision, slots: { main: { content: sourceText, contentmodel: 'json' } } }] }] } } });
			}
			if (params.list === 'search') {
				return Promise.resolve({ data: { query: { search: [{ title: 'Template:New' }, { title: 'Template:False positive' }] } } });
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
			const redirects = titles.includes('Template:New variant') ? [{ from: 'Template:New variant', to: 'Template:New' }] : [];
			const pages = titles.map((title) => title === 'Template:New variant' ? 'Template:New' : title).map((title) => {
				const entry = dataPages.get(title);
				return entry ? { title, ns: 10, pageid: entry.pageid, revisions: [{ slots: { main: { content: entry.content } } }] } : { title, ns: 10, missing: true };
			});
			return Promise.resolve({ data: { query: { pages, redirects } } });
		},
		postWithToken(token: string, params: MwApiParams) {
			assert.equal(token, 'csrf');
			assert.equal(params.title, title);
			assert.equal(params.baserevid, configRevision);
			assert.equal(params.nocreate, true);
			sourceText = String(params.text);
			configRevision++;
			wikiWrites.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success', newrevid: configRevision } } });
		},
	} as unknown as MediaWikiApi;
	return {
		api, wikiWrites, githubWrites,
		read: () => Promise.resolve({ content: '', sha: 'initial-sha' }),
		write(path: string, options: { sha?: string; content: string }) {
			githubWrites.push({ path, sha: options.sha, content: options.content });
			return Promise.resolve();
		},
	};
}

test('updates only the JSON registry with its base revision and publishes verified aliases to GitHub', async () => {
	const mock = mockSync();
	await updateNavboxWrappers(mock.api, mock);
	assert.equal(mock.wikiWrites.length, 1);
	assert.deepEqual(JSON.parse(String(mock.wikiWrites[0].text)), { 'Template:Manual': 'custom', 'Template:New': 'page' });
	assert.deepEqual(mock.githubWrites.map(({ path, sha, content }) => [path, sha, JSON.parse(content)]), [
		['data/qiuwen/navboxWrappers.json', 'initial-sha', {
			sourceRevision: 11,
			wrappers: {
				'Template:Manual': { parameter: 'custom', redirects: [], variants: [] },
				'Template:New': { parameter: 'page', redirects: ['Template:New alias'], variants: ['Template:New variant'] },
			},
		}],
	]);
});

test('does not touch either destination if the manually editable registry changed during discovery', async () => {
	const mock = mockSync({ concurrentEdit: true });
	await assert.rejects(updateNavboxWrappers(mock.api, mock), /人工编辑/);
	assert.deepEqual(mock.wikiWrites, []);
	assert.deepEqual(mock.githubWrites, []);
});
