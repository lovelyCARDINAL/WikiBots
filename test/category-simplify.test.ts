import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { simplifyQiuwenCategory } from '#qiuwen/category-simplify.ts';

const OLD = 'Category:軟體';
const CN = 'Category:软件';

function mockWiki({ occupied = false, alreadyMoved = false, stillHasMembers = false, redirectChanged = false, incompleteMembership = false } = {}): {
	api: MediaWikiApi;
	writes: MwApiParams[];
} {
	let moved = alreadyMoved;
	let migrated = false;
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.generator === 'categorymembers') {
				assert.equal(params.gcmtitle, OLD);
				assert.equal(params.rvslots, 'main');
				return Promise.resolve({
					data: { query: { pages: [{
						pageid: 3, title: '文档', revisions: [{ revid: 30, slots: { main: { content: '正文\n[[Category:軟體|Software]]' } } }],
					}] } },
				});
			}
			if (params.titles === CN) {
				return Promise.resolve({ data: { query: {
					pages: [{ title: CN, ns: 14, ...moved || occupied ? { pageid: moved ? 1 : 5 } : { missing: true } }],
				} } });
			}
			assert.equal(params.titles, OLD);
			const final = params.list === 'categorymembers';
			return Promise.resolve({ data: { query: {
				pages: [{
					pageid: moved ? 2 : 1, title: OLD, ns: 14, redirect: moved,
					varianttitles: { 'zh-cn': CN, 'zh-hans': 'Category:软体' },
					revisions: [{
						revid: final && redirectChanged ? 23 : 20,
						slots: { main: { content: moved ? `#重定向 [[${CN}]]\n` : '繁体分类介绍' } },
					}],
				}],
				...final && !incompleteMembership && { categorymembers: stillHasMembers || !migrated ? [{ title: '剩余项' }] : [] },
			} } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			switch (params.action) {
				case 'move':
					assert.equal(params.fromid, 1);
					assert.equal(params.to, CN);
					assert.equal(params.noredirect, undefined);
					moved = true;
					return Promise.resolve({ data: { move: { from: OLD, to: CN } } });
				case 'edit':
					assert.equal(params.pageid, '3');
					assert.equal(params.baserevid, 30);
					assert.equal(params.text, `正文\n[[${CN}|Software]]`);
					migrated = true;
					return Promise.resolve({ data: { edit: { result: 'Success' } } });
				case 'delete':
					assert.equal(params.pageid, 2);
					assert(migrated);
					return Promise.resolve({ data: { 'delete': { title: OLD } } });
				default:
					throw new Error(`Unexpected write: ${String(params.action)}`);
			}
		},
	} as unknown as MediaWikiApi;
	return { api, writes };
}

test('category simplification moves to zh-cn, preserves sort keys, then deletes the empty old redirect', async () => {
	const { api, writes } = mockWiki();
	await simplifyQiuwenCategory(api, '分類:軟體');
	assert.deepEqual(writes.map(({ action }) => action), ['move', 'edit', 'delete']);
});

test('category simplification resumes or skips safely when the target, membership or redirect changed', async () => {
	for (const [options, expected] of [
		[{ alreadyMoved: true }, ['edit', 'delete'] ],
		[{ occupied: true }, [] ],
		[{ stillHasMembers: true }, ['move', 'edit'] ],
		[{ redirectChanged: true }, ['move', 'edit'] ],
		[{ incompleteMembership: true }, ['move', 'edit'] ],
	] as const) {
		const { api, writes } = mockWiki(options);
		await simplifyQiuwenCategory(api, OLD);
		assert.deepEqual(writes.map(({ action }) => action), expected);
	}
});
