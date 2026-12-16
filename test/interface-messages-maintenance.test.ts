import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { recordPageChange, withWikiWriteSummary } from '#lib/runtime/wikiWriteSummary.ts';
import { planGadgetMessages, readGadgetMessagePages } from '#moegirl/lib/interface-messages-maintenance.ts';
import { messagePageChangeReport, syncMissingMessageNotice, updateMissingMessageNotice, type MissingMessages } from '#moegirl/lib/missing-message.ts';

const owner = 'interface-messages-maintenance';
const updateGadgetMessageNotice = (content: string, missing: MissingMessages) => updateMissingMessageNotice(content, missing, owner);

test('queries all MediaWiki:Gadget- pages including continuations', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: params.apcontinue
				? { query: { allpages: [{ pageid: 2, title: 'MediaWiki:Gadget-A/zh-hk' }] } }
				: {
					query: { allpages: [{ pageid: 1, title: 'MediaWiki:Gadget-A' }] },
					'continue': { 'continue': '-||', apcontinue: 'Gadget-A/zh-hk' },
				} });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual((await readGadgetMessagePages(api)).map(({ pageid }) => pageid), [1, 2]);
	assert.deepEqual(calls[0], {
		list: 'allpages', apnamespace: 8, apprefix: 'Gadget-', aplimit: 'max', formatversion: 2,
	});
	assert.equal(calls[1].apcontinue, 'Gadget-A/zh-hk');
});

test('one missing variant is enough; only orphan description pages are removal candidates', () => {
	const pages = [
		'MediaWiki:Gadget-Shared name',
		'MediaWiki:Gadget-Shared name/zh-hans',
		'MediaWiki:Gadget-Shared name/zh-cn',
		'MediaWiki:Gadget-Shared name/zh-hant',
		'MediaWiki:Gadget-Shared name/zh-tw',
		'MediaWiki:Gadget-LiveOnly/zh-cn',
		'MediaWiki:Gadget-Old',
		'MediaWiki:Gadget-Old/zh-hk',
		'MediaWiki:Gadget-Old.js',
		'MediaWiki:Gadget-Old.css',
		'MediaWiki:Gadget-Old.json',
		'MediaWiki:Gadget-Old/documentation',
		'MediaWiki:Gadget-section-browsing/zh-cn',
	].map((title, i) => ({ title, pageid: i + 1 }));
	const plan = planGadgetMessages(['Shared_name'], ['LiveOnly'], pages);
	assert.deepEqual([...plan.missing], [ ['MediaWiki:Gadget-Shared name', ['MediaWiki:Gadget-Shared name/zh-hk'] ] ]);
	assert.deepEqual(plan.unused, pages.slice(6, 8));
});

test('maintains a single owned reminder and leaves other uses of the shared template alone', () => {
	const content = '{{Missing message|pages=Other}}\n== Discussion ==\nHello';
	const missing = { zh: ['MediaWiki:Gadget-A/zh-hk'], commons: ['MediaWiki:Gadget-A'] };
	const result = updateGadgetMessageNotice(content, missing);
	assert.match(result, /\[\[:MediaWiki:Gadget-A\/zh-hk\|/);
	assert.match(result, /\[\[:cm:MediaWiki:Gadget-A\|/);
	assert.equal(updateGadgetMessageNotice(result, missing), result);
	const partial = updateGadgetMessageNotice(result, { zh: missing.zh });
	assert.doesNotMatch(partial, /\|commons=/);
	assert.equal(updateGadgetMessageNotice(partial, {}), content);
	assert.equal(updateGadgetMessageNotice(content, {}), content);
});

test('removing a reminder uses the same blank talk-page rules as Invalid CGroup', async () => {
	const root = 'MediaWiki:Gadget-A';
	const title = 'MediaWiki talk:Gadget-A';
	const notice = updateGadgetMessageNotice('', { zh: [root] });
	for (const [content, rights, expected] of [
		[notice, ['delete'], 'delete'],
		[notice, [], 'edit'],
		[`${notice}\nExisting discussion`, ['delete'], 'edit'],
	] as const) {
		const writes: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => Promise.resolve({ data: { query: params.meta === 'userinfo'
				? { userinfo: { rights } }
				: { pages: [{ lastrevid: 9, revisions: [{ slots: { main: { content } } }] }] } } }),
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: params.action === 'delete' ? { 'delete': { title } } : { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await syncMissingMessageNotice(api, root, {}, { owner });
		assert.deepEqual(writes.map(({ action }) => action), [expected]);
		assert.equal(writes[0].title, title);
		if (expected === 'edit') {
			assert.equal(writes[0].baserevid, 9);
			assert.equal(writes[0].text, content.includes('Existing discussion') ? 'Existing discussion' : '');
		}
	}
});

test('summarizes new and deleted discussion pages, not edits or already-missing pages', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-message-summary-'));
	const path = join(directory, 'summary.md');
	const artifact = join(directory, 'message-maintenance.md');
	const previous = process.env.GITHUB_STEP_SUMMARY;
	const previousArtifact = process.env.WIKI_PAGE_CHANGE_REPORT;
	process.env.GITHUB_STEP_SUMMARY = path;
	process.env.WIKI_PAGE_CHANGE_REPORT = artifact;
	t.after(async () => {
		if (previous === undefined) {
			delete process.env.GITHUB_STEP_SUMMARY;
		} else {
			process.env.GITHUB_STEP_SUMMARY = previous;
		}
		if (previousArtifact === undefined) {
			delete process.env.WIKI_PAGE_CHANGE_REPORT;
		} else {
			process.env.WIKI_PAGE_CHANGE_REPORT = previousArtifact;
		}
		await rm(directory, { recursive: true, force: true });
	});
	const makeApi = (talk: unknown, alreadyMissing = false) => ({
		post: (params: MwApiParams) => Promise.resolve({ data: { query: params.meta === 'userinfo'
			? { userinfo: { rights: ['delete'] } }
			: { pages: [talk] } } }),
		postWithToken: (_token: string, params: MwApiParams) => {
			if (params.action === 'delete' && alreadyMissing) {
				return Promise.reject(new MediaWikiApiError([{ code: 'missingtitle', text: 'Missing title' }]));
			}
			return Promise.resolve({ data: params.action === 'delete'
				? { 'delete': { title: params.title } }
				: { edit: { result: 'Success' } } });
		},
	}) as unknown as MediaWikiApi;
	const existing = (content: string) => ({ lastrevid: 9, revisions: [{ slots: { main: { content } } }] });
	await assert.rejects(withWikiWriteSummary(async () => {
		const created = 'MediaWiki:Gadget-New';
		await syncMissingMessageNotice(makeApi({ missing: true }), created, { zh: [created] }, { owner });
		await syncMissingMessageNotice(makeApi(existing('Human comment')), 'MediaWiki:Gadget-Edited', { zh: [created] }, { owner });
		const notice = updateGadgetMessageNotice('', { zh: [created] });
		await syncMissingMessageNotice(makeApi(existing(notice)), 'MediaWiki:Gadget-Removed', {}, { owner });
		await syncMissingMessageNotice(makeApi(existing(notice), true), 'MediaWiki:Gadget-Gone', {}, { owner });
		throw new Error('later task error');
	}, messagePageChangeReport), /later task error/u);
	const summary = await readFile(path, 'utf8');
	assert.equal(await readFile(artifact, 'utf8'), summary);
	assert.match(summary, /## 界面消息维护报告/u);
	assert.match(summary, /### 新建页面（1 页）/u);
	assert.match(summary, /https:\/\/mzh\.moegirl\.org\.cn\/index\.php\?title=MediaWiki_talk%3AGadget-New/u);
	assert.match(summary, /### 删除页面（1 页）/u);
	assert.match(summary, /https:\/\/mzh\.moegirl\.org\.cn\/index\.php\?title=MediaWiki_talk%3AGadget-Removed/u);
	assert.doesNotMatch(summary, /Gadget-(Edited|Gone)/u);

	await withWikiWriteSummary(() => {}, messagePageChangeReport);
	const zero = await readFile(artifact, 'utf8');
	assert.match(zero, /### 新建页面（0 页）/u);
	assert.match(zero, /### 删除页面（0 页）/u);
	assert.equal((await readFile(path, 'utf8')).slice(summary.length), zero);
	await withWikiWriteSummary(() => {
		recordPageChange('deleted', 'commons', 'MediaWiki:Gadget-Test (a)&b/zh-hk');
	}, messagePageChangeReport);
	const updated = (await readFile(path, 'utf8')).slice(summary.length);
	assert.match(updated, /### 新建页面（0 页）\n\n无。\n\n### 删除页面（0 页）\n\n无。/u);
	assert.ok(updated.includes('`commons` · [MediaWiki&#58;Gadget&#45;Test &#40;a&#41;&#38;b&#47;zh&#45;hk]'));
	assert.match(updated, /https:\/\/commons\.moegirl\.org\.cn\/index\.php\?title=MediaWiki%3AGadget-Test_%28a%29%26b%2Fzh-hk/u);
});
