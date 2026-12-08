import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { runNullEditCategoryPass } from '#lib/wiki/nulledit-category-continuation.ts';
import { startNullEditCategoryScan } from '#lib/wiki/nulledit.ts';

test('serializable handoffs resume the exact category cursor and edit queue for as many passes as needed', async (t) => {
	t.mock.method(console, 'log', () => {});
	const reads: Array<string | number> = [];
	const edits: number[] = [];
	const category = { pageid: 2, title: 'Category:Child', ns: 14, categoryinfo: { size: 2 } };
	const api = {
		post: (params: MwApiParams) => {
			if (params.gcmcontinue) {
				assert.equal(params.continue, '-||');
				reads.push(String(params.gcmcontinue));
				return Promise.resolve({ data: { query: { pages: [category, { pageid: 4, ns: 0 }] } } });
			}
			if (params.gcmtitle) {
				reads.push(String(params.gcmtitle));
				return Promise.resolve({ data: {
					query: { pages: [category, { pageid: 3, ns: 6 }] },
					'continue': { 'continue': '-||', gcmcontinue: 'exact-cursor' },
				} });
			}
			reads.push(Number(params.gcmpageid));
			return Promise.resolve({ data: { query: { pages: [{ pageid: 4, ns: 0 }, { pageid: 5, ns: 0 }] } } });
		},
		postWithToken: (_token: string, { pageid }: MwApiParams) => {
			edits.push(Number(pageid));
			return Promise.resolve({ data: { edit: { result: 'Success', nochange: true } } });
		},
	} as unknown as MediaWikiApi;

	type State = Awaited<ReturnType<typeof runNullEditCategoryPass>>;
	let state: State = { phase: 'scan', scan: startNullEditCategoryScan(['Root']) };
	const phases: string[] = [];
	for (let pass = 0; state && pass < 10; pass++) {
		const calls = reads.length + edits.length;
		phases.push(state.phase);
		state = await runNullEditCategoryPass(api, state, 1, {
			shouldPause: () => reads.length + edits.length > calls,
			log: () => {},
		});
		state = JSON.parse(JSON.stringify(state)) as State;
	}
	assert.equal(state, null);
	assert.deepEqual(phases, ['scan', 'scan', 'scan', 'edit', 'edit', 'edit', 'edit']);
	assert.deepEqual(reads, ['Category:Root', 'exact-cursor', 2]);
	assert.deepEqual(edits, [2, 3, 4, 5]);
});
