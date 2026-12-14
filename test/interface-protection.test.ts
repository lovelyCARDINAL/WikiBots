import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { ensureInterfaceProtection } from '#moegirl/interface-protection.ts';

const title = 'MediaWiki:Example';

function mockApi(): { api: MediaWikiApi; calls: { token: string; params: MwApiParams }[] } {
	const calls: { token: string; params: MwApiParams }[] = [];
	const api = {
		postWithToken: (token: string, params: MwApiParams) => {
			calls.push({ token, params });
			return Promise.resolve({ data: { protect: { title } } });
		},
	} as unknown as MediaWikiApi;
	return { api, calls };
}

test('writes desired interface protection without replacing an unrelated rule or its expiry', async () => {
	const { api, calls } = mockApi();
	const expiry = '2027-01-01T00:00:00Z';
	await ensureInterfaceProtection(api, title, false, [
		{ type: 'edit', level: 'sysop', expiry: 'infinity', cascade: true },
		{ type: 'move', level: 'sysop', expiry: 'infinity', source: 'MediaWiki:Parent' },
		{ type: 'upload', level: 'autoconfirmed', expiry },
	]);
	assert.deepEqual(calls, [{
		token: 'csrf',
		params: {
			action: 'protect',
			title,
			protections: 'upload=autoconfirmed|edit=sysop|move=sysop',
			expiry: `${expiry}|infinite|infinite`,
			cascade: true,
			reason: '公告、原因表单和黑白名单等仅限管理员使用的页面',
			tags: 'Bot',
			watchlist: 'nochange',
		},
	}]);
});

test('protects creation when the interface title does not exist', async () => {
	const { api, calls } = mockApi();
	await ensureInterfaceProtection(api, title, true, []);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].params.protections, 'create=sysop');
	assert.equal(calls[0].params.expiry, 'infinite');
});

test('does not write if all required direct protections are permanent, regardless of order or extra rules', async () => {
	const { api, calls } = mockApi();
	await ensureInterfaceProtection(api, title, false, [
		{ type: 'move', level: 'sysop', expiry: 'infinity' },
		{ type: 'upload', level: 'autoconfirmed', expiry: '2027-01-01T00:00:00Z' },
		{ type: 'edit', level: 'sysop', expiry: 'infinite' },
	]);
	assert.deepEqual(calls, []);
});
