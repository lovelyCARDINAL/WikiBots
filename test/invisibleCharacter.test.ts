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
	await cleanInvisibleCharacterPage(api, 10, '[[Category:示例]]', {});
	await cleanInvisibleCharacterPage(api, 11, 'A\u180EB', { '180e': [11] });
	await cleanInvisibleCharacterPage(api, 12, 'A\u200BB', {});
	await cleanInvisibleCharacterPage(api, 13, 'A\u200BB', {});
	await cleanInvisibleCharacterPage(api, 14, '[[Category:示\u200B例]]', {});
	assert.deepEqual(writes.map(({ pageid, text }) => [pageid, text]), [
		[12, 'AB'], [13, 'AB'], [14, '[[Category:示例]]'],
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
	await cleanInvisibleCharacterPage(api, 20, 'A\u200BB', {});
	assert.equal(process.exitCode, 1);
	assert.equal(warn.mock.callCount(), 0);
	assert.equal(error.mock.calls[0]?.arguments[0], 'edit(pageid=20) 执行失败:');
});
