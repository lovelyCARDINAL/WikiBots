import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi } from 'wiki-saikou';
import { findBlockedRightsCandidates, hasOldSitewideBlock } from '../tasks/moegirl/lib/blocked-remove-userrights.ts';

type Api = Pick<MediaWikiApi, 'post'>;

function mockApi(...pages: unknown[]) {
	const requests: unknown[] = [];
	const api = {
		post(params: unknown) {
			requests.push(params);
			assert.ok(pages.length);
			return Promise.resolve({ data: pages.shift() });
		},
	} as Api;
	return { api, requests };
}

test('paginates group members, deduplicates by ID and recognizes the MediaWiki infinite marker', async () => {
	const a = { userid: 1, name: 'Example', blockexpiry: 'infinite' };
	const b = { userid: 2, name: 'Another', blockexpiry: 'infinity' };
	const continuation = { 'continue': '-||', aufrom: 'Another' };
	const { api, requests } = mockApi(
		{ query: { allusers: [a, { userid: 3, name: 'Unblocked' }] }, 'continue': continuation },
		{ query: { allusers: [a, b] } },
	);
	assert.deepEqual(await findBlockedRightsCandidates(api), [{ userid: 1, name: 'Example' }, { userid: 2, name: 'Another' }]);
	assert.deepEqual(requests[1], { ...(requests[0] as object), ...continuation });
});

const candidate = { userid: 1, name: 'Example' };
const cutoff = Date.parse('2026-12-07T00:00:00Z');
const sitewide = { userid: 1, expiry: 'infinity', partial: false, timestamp: '2026-12-06T00:00:00Z' };

test('accepts only a single active block with both the required duration and sitewide scope', async () => {
	const mixed = [
		{ ...sitewide, expiry: '2027-01-01T00:00:00Z' },
		{ ...sitewide, partial: true },
		{ ...sitewide, partial: undefined },
		{ ...sitewide, timestamp: '2026-12-07T00:00:00Z' },
		{ ...sitewide, userid: 2 },
	];
	const { api } = mockApi({ query: { blocks: mixed } });
	assert.equal(await hasOldSitewideBlock(api, candidate, cutoff), false);
});

test('follows block continuation and accepts a confirmed old sitewide block', async () => {
	const continuation = { 'continue': '-||', bkcontinue: 'next' };
	const { api, requests } = mockApi(
		{ query: { blocks: [{ ...sitewide, partial: true }] }, 'continue': continuation },
		{ query: { blocks: [sitewide] } },
	);
	assert.equal(await hasOldSitewideBlock(api, candidate, cutoff), true);
	assert.deepEqual(requests[1], { ...(requests[0] as object), ...continuation });
});
