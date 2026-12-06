import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { simplifyQiuwenCategory } from '#qiuwen/category-simplify.ts';

const OLD = 'Category:軟體';
const CN = 'Category:软件';
const MANUAL = 'Category:软件技术';
const ALIAS = 'Category:软体';

function mockWiki({ occupied = false, alreadyMoved = false, stillHasMembers = false, sourceChanged = false,
	redirectChanged = false, incompleteMembership = false, aliasOccupied = false, target = CN } = {}): {
	api: MediaWikiApi;
	writes: MwApiParams[];
	targetReads: MwApiParams[];
} {
	let moved = alreadyMoved;
	let migrated = false;
	const writes: MwApiParams[] = [];
	const targetReads: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			assert.equal(params.formatversion, 2);
			if (params.generator === 'categorymembers') {
				assert.equal(params.gcmtitle, OLD);
				assert.equal(params.rvslots, 'main');
				return Promise.resolve({
					data: { query: { pages: [{
						pageid: 3, title: '文档', revisions: [{ revid: 30, slots: { main: { content: aliasOccupied
							? '正文\n[[Category:軟體|Software]]\n[[Category:软体]]\n{{Cat2|软体}}'
							: '正文\n[[分類:软体|Software]]\n{{Cat2|软体}}\n{{Stub category|category=软体}}\n{{Asbox|category2=软体}}' } } }],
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
				targetReads.push(params);
				return Promise.resolve({ data: { query: { pages: [
					{ title: target, ns: 14, ...moved || occupied ? { pageid: moved ? 1 : 5 } : { missing: true } },
					...params.titles.includes(OLD) ? [{ title: OLD, ns: 14, pageid: sourceChanged ? 6 : 1 }] : [],
					...params.titles.includes(ALIAS) ? [{ title: ALIAS, ns: 14, ...aliasOccupied ? { pageid: 7 } : { missing: true } }] : [],
					...target !== CN && params.titles.includes(CN) ? [{ title: CN, ns: 14, missing: true }] : [],
				] } } });
			}
			assert.equal(params.titles, OLD);
			return Promise.resolve({ data: { query: {
				pages: [{
					pageid: moved ? 2 : 1, title: OLD, ns: 14, redirect: moved,
					varianttitles: { 'zh-cn': CN, 'zh-hans': '分类:软体' },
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
					migrated = true;
					return Promise.resolve({ data: { edit: { result: 'Success' } } });
				default:
					throw new Error(`Unexpected write: ${String(params.action)}`);
			}
		},
	} as unknown as MediaWikiApi;
	return { api, writes, targetReads };
}

test('category migration honors the explicit target instead of zh-cn, preserves sort keys, and retains the old redirect', async () => {
	const { api, writes } = mockWiki({ target: MANUAL });
	await simplifyQiuwenCategory(api, '分類:軟體', '分类:软件技术');
	assert.deepEqual(writes.map(({ action }) => action), ['move', 'edit']);
	assert.equal(writes[1].text, `正文\n[[${MANUAL}|Software]]\n{{Cat2|软件技术}}\n{{Stub category|category=软件技术}}\n{{Asbox|category2=软件技术}}`);
});

test('category migration preserves independent variant categories and queries the target once on a rerun', async () => {
	const { api, writes, targetReads } = mockWiki({ alreadyMoved: true, aliasOccupied: true });
	await simplifyQiuwenCategory(api, OLD, CN);
	assert.deepEqual(writes.map(({ action }) => action), ['edit']);
	assert.equal(writes[0].text, `正文\n[[${CN}|Software]]\n[[Category:软体]]\n{{Cat2|软体}}`);
	assert.equal(targetReads.length, 1);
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
