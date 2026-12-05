import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { fixNavboxNames, planNavboxName } from '../tasks/qiuwen/navbox-fix-name.ts';

const calls = new Map([
	['Template:Navbox', { canonical: 'Template:Navbox', parameter: 'name' }],
	['Template:NavBox', { canonical: 'Template:Navbox', parameter: 'name' }],
	['Template:US_county_navigation_box', { canonical: 'Template:US_county_navigation_box', parameter: 'template_name' }],
	['Template:美國縣導航框', { canonical: 'Template:US_county_navigation_box', parameter: 'template_name' }],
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
		['{{#invoke:navbox|groups|name=Old}}', 'name'],
		['{{#invoke:Navbox with columns|navbox|name=Old}}', 'name'],
	]) {
		assert.equal(planNavboxName(source, 'Template:New location', calls)?.text,
			source.replace(`${field}=Old`, `${field}=New location`));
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
		'{{Navbox|navbar=plain|name=Old}}',
		'{{Navbox|name=Old}}<noinclude>{{nobots}}</noinclude>',
	]) {
		assert.equal(planNavboxName(source, 'Template:New', calls), undefined, source);
	}
	assert.equal(planNavboxName('{{Navbox|name=Old}}', 'Template:New/doc', calls), undefined);
	assert.equal(planNavboxName('{{US county navigation box|template_name=Old}}', 'Template:US county navigation box', calls), undefined);
});

test('paginates candidate reads, deduplicates revisions and guards writes with the revision', async () => {
	const writes: MwApiParams[] = [];
	const reads: MwApiParams[] = [];
	const candidate = (pageid: number, title: string, content: string) => ({
		pageid, ns: 10, title, revisions: [{ revid: 2145, slots: { main: { contentmodel: 'wikitext', content } } }],
	});
	const franklin = candidate(1, 'Template:Franklin County', '{{US county navigation box|template_name=Old name}}');
	const staleAlias = candidate(2, 'Template:Different', '{{国家队|name=Old name}}');
	const api = {
		post: (params: MwApiParams) => {
			if (params.generator === 'transcludedin') {
				reads.push(params);
				return reads.length === 1
					? { data: { 'continue': { gticontinue: 'next', 'continue': 'gticontinue||' }, query: { pages: [franklin, staleAlias] } } }
					: { data: { query: { pages: [franklin] } } };
			}
			const titles = Array.isArray(params.titles) ? params.titles : String(params.titles).split('|');
			return { data: { query: {
				pages: titles.map((title) => ({ title, pageid: title === 'Template:National squad' ? 5 : 10, ns: 10 })),
			} } };
		},
		postWithToken: (_type: string, params: MwApiParams) => {
			writes.push(params);
			return { data: { edit: { result: 'Success' } } };
		},
	} as unknown as MediaWikiApi;
	await fixNavboxNames(api);
	assert.equal(reads[0].gtinamespace, 10);
	assert.equal(reads[1].gticontinue, 'next');
	assert.equal(reads[1].titles, reads[0].titles);
	assert.ok(reads.some(({ titles }) => String(titles).includes('Template:US_county_navigation_box')));
	assert.deepEqual(writes, [{
		action: 'edit',
		title: 'Template:Franklin County',
		text: '{{US county navigation box|template_name=Franklin County}}',
		baserevid: 2145,
		nocreate: true,
		bot: true,
		minor: true,
		watchlist: 'nochange',
		summary: '[Bot] 修复 Navbox 模板名称：Old name → Franklin County',
	}]);
});
