import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { cleanInvisibleCharacterPage } from '#moegirl/invisible-character.ts';

test('invisible-character cleanup skips unchanged pages and warns without failing on protected edits', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});
	const writes: MwApiParams[] = [];
	const { exitCode } = process;
	t.after(() => {
		process.exitCode = exitCode;
	});
	process.exitCode = undefined;
	const api = {
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			if (params.pageid === 12) {
				return Promise.reject(new MediaWikiApiError([{ code: 'protectedpage', text: 'Edit denied' }]));
			}
			if (params.pageid === 13) {
				return Promise.resolve({ data: { errors: [{ code: 'cascadeprotected', text: 'Edit denied' }] } });
			}
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await cleanInvisibleCharacterPage(api, 10, { content: '[[Category:示例]]', revid: 110 }, {});
	await cleanInvisibleCharacterPage(api, 11, { content: 'A\u180EB', revid: 111 }, { '180e': [11] });
	await cleanInvisibleCharacterPage(api, 12, { content: 'A\u200BB', revid: 112 }, {});
	await cleanInvisibleCharacterPage(api, 13, { content: 'A\u200BB', revid: 113 }, {});
	await cleanInvisibleCharacterPage(api, 14, { content: '[[Category:示\u200B例]]', revid: 114 }, {});
	assert.deepEqual(writes.map(({ pageid, text, baserevid, nocreate }) => [pageid, text, baserevid, nocreate]), [
		[12, 'AB', 112, true], [13, 'AB', 113, true], [14, '[[Category:示例]]', 114, true],
	]);
	assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
		'[PROTECTED] edit(pageid=12) 跳过: 页面受保护（protectedpage）: Edit denied', '[PROTECTED] edit(pageid=13) 跳过: 页面受保护（cascadeprotected）: Edit denied',
	]);
	assert.equal(error.mock.callCount(), 0);
	assert.equal(process.exitCode, undefined);
});

test('invisible-character cleanup still marks unexpected or mixed edit errors as failures', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});
	const { exitCode } = process;
	t.after(() => {
		process.exitCode = exitCode;
	});
	process.exitCode = undefined;
	const api = {
		postWithToken: () => Promise.reject(new MediaWikiApiError([
			{ code: 'protectedpage', text: 'Edit denied' }, { code: 'assertbotfailed', text: 'Bot session lost' },
		])),
	} as unknown as MediaWikiApi;
	await cleanInvisibleCharacterPage(api, 20, { content: 'A\u200BB', revid: 120 }, {});
	assert.equal(process.exitCode, 1);
	assert.equal(warn.mock.callCount(), 0);
	assert.equal(error.mock.calls[0]?.arguments[0], 'edit(pageid=20) 执行失败:');
});

test('invisible-character cleanup reapplies page exceptions to the latest human edit after a conflict', async () => {
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			assert.equal(params.pageids, '21');
			assert.equal(params.rvprop, 'ids|content');
			return Promise.resolve({ data: { query: { pages: [{ pageid: 21, revisions: [{ revid: 122, content: 'Human\u180E edit\u200B' }] }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			if (writes.length === 1) {
				return Promise.resolve({ data: { errors: [{ code: 'editconflict', text: 'Edit conflict' }] } });
			}
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await cleanInvisibleCharacterPage(api, 21, { content: 'Old\u200B', revid: 121 }, { '180e': [21] });
	assert.deepEqual(writes.map(({ text, baserevid }) => [text, baserevid]), [ [
		'Old', 121,
	], [
		'Human\u180E edit', 122,
	] ]);
});

test('invisible-character cleanup sends no second edit if the latest revision is already clean', async (t) => {
	const write = t.mock.fn(() => Promise.reject(new MediaWikiApiError([{ code: 'editconflict', text: 'Edit conflict' }])));
	const api = {
		post: () => Promise.resolve({ data: { query: { pages: [{ pageid: 22, revisions: [{ revid: 122, content: 'Already clean' }] }] } } }),
		postWithToken: write,
	} as unknown as MediaWikiApi;
	await cleanInvisibleCharacterPage(api, 22, { content: 'Old\u200B', revid: 121 }, {});
	assert.equal(write.mock.callCount(), 1);
});

test('invisible-character cleanup fails after two fresh retries without resending a stale edit', async (t) => {
	t.mock.method(console, 'error', () => {});
	const { exitCode } = process;
	t.after(() => {
		process.exitCode = exitCode;
	});
	process.exitCode = undefined;
	const writes: MwApiParams[] = [];
	const read = t.mock.fn(() => Promise.resolve({
		data: { query: { pages: [{ pageid: 23, revisions: [{ revid: 121 + writes.length, content: `Edit ${writes.length}\u200B` }] }] } },
	}));
	const api = {
		post: read,
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.reject(new MediaWikiApiError([{ code: 'editconflict', text: 'Edit conflict' }]));
		},
	} as unknown as MediaWikiApi;
	await cleanInvisibleCharacterPage(api, 23, { content: 'Old\u200B', revid: 121 }, {});
	assert.equal(read.mock.callCount(), 2);
	assert.deepEqual(writes.map(({ text, baserevid }) => [text, baserevid]), [
		['Old', 121], ['Edit 1', 122], ['Edit 2', 123],
	]);
	assert.equal(process.exitCode, 1);
});
