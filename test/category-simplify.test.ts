import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { simplifyQiuwenCategory } from '#qiuwen/category-simplify.ts';

const OLD = 'Category:軟體';
const CN = 'Category:软件';
const MANUAL = 'Category:软件技术';

function mockWiki({ occupied = false, alreadyMoved = false, stillHasMembers = false, sourceChanged = false,
	redirectChanged = false, incompleteMembership = false, target = CN } = {}): {
	api: MediaWikiApi;
	writes: MwApiParams[];
} {
	let moved = alreadyMoved;
	let migrated = false;
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			assert.equal(params.formatversion, 2);
			if (params.generator === 'categorymembers') {
				assert.equal(params.gcmtitle, OLD);
				assert.equal(params.rvslots, 'main');
				return Promise.resolve({
					data: { query: { pages: [{
						pageid: 3, title: '文档', revisions: [{ revid: 30, slots: { main: { content: '正文\n[[Category:軟體|Software]]' } } }],
					}] } },
				});
			}
			if (params.list === 'categorymembers') {
				assert.equal(params.cmtitle, OLD);
				return Promise.resolve({ data: { query: {
					...!incompleteMembership && { categorymembers: stillHasMembers || !migrated ? [{ title: '剩余项' }] : [] },
				} } });
			}
			if (Array.isArray(params.titles)) {
				assert(params.titles.includes(target));
				return Promise.resolve({ data: { query: { pages: [
					{ title: target, ns: 14, ...moved || occupied ? { pageid: moved ? 1 : 5 } : { missing: true } },
					...params.titles.includes(OLD) ? [{ title: OLD, ns: 14, pageid: sourceChanged ? 6 : 1 }] : [],
				] } } });
			}
			assert.equal(params.titles, OLD);
			return Promise.resolve({ data: { query: {
				pages: [{
					pageid: moved ? 2 : 1, title: OLD, ns: 14, redirect: moved,
					varianttitles: { 'zh-cn': CN, 'zh-hans': 'Category:软体' },
					revisions: [{
						revid: 20,
						slots: { main: { content: moved ? `#重定向 [[${redirectChanged ? 'Category:其他' : target}]]\n` : '繁体分类介绍' } },
					}],
				}],
			} } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			switch (params.action) {
				case 'move':
					assert.equal(params.from, OLD);
					assert.equal(params.fromid, undefined);
					assert.equal(params.to, target);
					assert.equal(params.noredirect, undefined);
					moved = true;
					return Promise.resolve({ data: { move: { from: OLD, to: target } } });
				case 'edit':
					assert.equal(params.pageid, '3');
					assert.equal(params.baserevid, 30);
					assert.equal(params.text, `正文\n[[${target}|Software]]`);
					migrated = true;
					return Promise.resolve({ data: { edit: { result: 'Success' } } });
				default:
					throw new Error(`Unexpected write: ${String(params.action)}`);
			}
		},
	} as unknown as MediaWikiApi;
	return { api, writes };
}

test('category migration honors the explicit target instead of zh-cn, preserves sort keys, and retains the old redirect', async () => {
	const { api, writes } = mockWiki({ target: MANUAL });
	await simplifyQiuwenCategory(api, '分類:軟體', '分类:软件技术');
	assert.deepEqual(writes.map(({ action }) => action), ['move', 'edit']);
});

test('category migration rejects a missing destination before making requests', async () => {
	const { api, writes } = mockWiki();
	await assert.rejects(simplifyQiuwenCategory(api, OLD, ''), /无效的分类标题/);
	assert.deepEqual(writes, []);
});

test('category migration resumes or skips safely and never deletes the redirect', async () => {
	for (const [options, expected] of [
		[{ alreadyMoved: true }, ['edit'] ],
		[{ occupied: true }, [] ],
		[{ sourceChanged: true }, [] ],
		[{ stillHasMembers: true }, ['move', 'edit'] ],
		[{ redirectChanged: true }, ['move'] ],
		[{ incompleteMembership: true }, ['move', 'edit'] ],
	] as const) {
		const { api, writes } = mockWiki(options);
		await simplifyQiuwenCategory(api, OLD, CN);
		assert.deepEqual(writes.map(({ action }) => action), expected);
	}
});
