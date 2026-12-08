import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { buildWarningNotice, collectMissingWarnings, dependencyQueries } from '../tasks/moegirl/lib/bot-use-warning.ts';
import { auditBotUseWarning } from '../tasks/moegirl/report-bot-use-warning.ts';

function mockApi(respond: (params: MwApiParams) => unknown): MediaWikiApi {
	return { post: (params: MwApiParams) => Promise.resolve({ data: respond(params) }) } as unknown as MediaWikiApi;
}

test('Dependency references retain titles and numeric IDs and de-duplicate each list', () => {
	assert.deepEqual(dependencyQueries(['Template:Ruby', '420215', 'Template:Ruby', '420215', 'Category:急需改进']), [
		{ titles: ['Template:Ruby', 'Category:急需改进'] }, { pageids: ['420215'] },
	]);
});

test('Warning scan follows redirects, checks the complete transclusion list, and skips missing and JSON pages', async () => {
	const requests: MwApiParams[] = [];
	const api = mockApi((params) => {
		requests.push(params);
		if (params.titles) {
			return { query: { pages: [
				{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' },
				{ pageid: 20, ns: 828, title: 'Module:Nav', contentmodel: 'Scribunto' },
				{ pageid: 30, ns: 828, title: 'Module:Data/config.json', contentmodel: 'json' },
				{ ns: 10, title: 'Template:Missing', missing: true },
			] } };
		}
		if (params.pageids) {
			return { query: { pages: [
				{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' },
				{ pageid: 40, ns: 14, title: 'Category:Resolved', contentmodel: 'wikitext' },
			] } };
		}
		return params.eicontinue
			? { query: { embeddedin: [{ pageid: 20 }] } }
			: { query: { embeddedin: [{ pageid: 10 }] }, 'continue': { 'continue': '-||', eicontinue: 'test' } };
	});
	const missing = await collectMissingWarnings(api, ['Template:Furigana', 'Template:Missing', 'Module:Nav', 'Module:Data/config.json', '10', '40']);
	assert.deepEqual(missing.map(({ pageid }) => pageid), [40]);
	assert.equal(requests[0]?.redirects, true);
	assert.equal(requests[2]?.eititle, 'Template:Bot use warning');
	assert.equal(requests[3]?.eicontinue, 'test');
});

test('Incomplete warning lookup is not reported as missing', async () => {
	const api = mockApi((params) => params.titles
		? { query: { pages: [{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' }] } }
		: { query: { embeddedin: [] }, warnings: { query: 'partial' } });
	await assert.rejects(() => collectMissingWarnings(api, ['Template:Ruby']), /未返回完整/u);
});

test('Notice combines the missing pages into one section and ignores ordering for duplicate checks', () => {
	const template = { pageid: 10, ns: 10, title: 'Template:Ruby' };
	const category = { pageid: 40, ns: 14, title: 'Category:Resolved' };
	const notice = buildWarningNotice([template, category]);
	assert.match(notice.text, /\[\[:Category:Resolved\]\]/u);
	assert.match(notice.text, /~~~~$/u);
	assert.equal(notice.marker, buildWarningNotice([category, template]).marker);
	assert.notEqual(notice.marker, buildWarningNotice([template]).marker);
});

test('Audit opens one section on the intended talk page only when a new batch is missing', async () => {
	const page = { pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' };
	const edits: MwApiParams[] = [];
	let content = '';
	let missing = true;
	const api = Object.assign(mockApi((params) => {
		if (params.list === 'embeddedin') {
			return { query: { embeddedin: missing ? [] : [{ pageid: 10 }] } };
		}
		if (params.titles === 'User talk:星海子') {
			return { query: { pages: [{ revisions: [{ revid: 123, slots: { main: { content } } }] }] } };
		}
		return { query: { pages: [page] } };
	}), {
		postWithToken: (_token: string, params: MwApiParams) => {
			edits.push(params);
			content += String(params.text);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	});
	await auditBotUseWarning(api, ['Template:Ruby']);
	await auditBotUseWarning(api, ['Template:Ruby']);
	missing = false;
	await auditBotUseWarning(api, ['Template:Ruby']);
	assert.equal(edits.length, 1);
	assert.equal(edits[0]?.title, 'User talk:星海子');
	assert.equal(edits[0]?.section, 'new');
	assert.equal(edits[0]?.baserevid, 123);
	assert.match(String(edits[0]?.text), /\[\[:Template:Ruby\]\]/u);
});
