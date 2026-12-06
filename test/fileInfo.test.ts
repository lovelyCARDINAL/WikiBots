import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { notifyAndLog } from '#moegirl/file-info.ts';

test('file-info distinguishes notices that were sent, blocked, or intentionally not sent', async (t) => {
	const warnings = t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'log', () => {});
	const writes: Array<MwApiParams['title']> = [];
	const api = {
		postWithToken: (_token: string, { title }: MwApiParams) => {
			writes.push(title);
			return Promise.resolve({ data: title === 'User talk:Protected'
				? { errors: [{ code: 'protectedpage', text: 'Cannot post notice' }] }
				: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	for (const [user, optedOut, expected] of [
		['Normal', false, ''],
		['Protected', false, ' 未通知'],
		['OptedOut', true, ' {{tlx|bots}}'],
	] as const) {
		assert.equal(await notifyAndLog(api, user, optedOut, '通知', '文件 || 问题'), `\n|-\n|{{user|${user}}} || 文件 || 问题 ||${expected}`);
	}
	assert.deepEqual(writes, ['User talk:Normal', 'User talk:Protected']);
	assert.equal(warnings.mock.callCount(), 1);
});
