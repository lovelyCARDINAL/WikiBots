import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { saveOrDeleteTalkPage } from '#lib/wiki/deletePage.ts';
import { checkOwnerNomination, checkDeletionAuthors, isCurrentDeletionRevision } from '#lib/wiki/deletionEvidence.ts';
import { processDeletionCandidates } from '#moegirl/lib/deletion-candidates.ts';
import { findNs2dNomination } from '../tasks/bwiki/valorant/lib/deleteNomination.ts';

const owner = 'Example';
const maintainer = 'ExampleBot';

function page(
	revisions: Record<string, unknown>[],
	next?: string,
	{ ns = 2, title = 'User:Example/Sandbox', lastrevid = 3 } = {},
) {
	return {
		query: { pages: [{ pageid: 1, ns, title, lastrevid, contentmodel: 'wikitext', revisions }] },
		...next ? { 'continue': { 'continue': '||', rvcontinue: next } } : {},
	};
}

function revision(revid: number, user: string, content = '', parentid = revid - 1) {
	return { revid, parentid, user, userid: 17, slots: { main: { content } } };
}

function mockApi(...responses: unknown[]) {
	const requests: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			requests.push(params);
			assert.ok(responses.length, 'unexpected request');
			return Promise.resolve({ data: responses.shift() });
		},
	} as unknown as MediaWikiApi;
	return { api, requests };
}

test('Moegirl follows continuation and stops on the first unapproved author', async () => {
	const { api, requests } = mockApi(
		page([revision(1, owner), revision(2, maintainer)], 'next'),
		page([revision(3, 'SomeoneElse')], 'unused'),
	);
	assert.deepEqual(await checkDeletionAuthors(api, 1, 2, new Set([maintainer])), { status: 'ineligible' });
	assert.equal(requests.length, 2);
	assert.equal(requests[1].rvcontinue, 'next');
	assert.equal(requests[1].continue, '||');
});

test('Moegirl rejects incomplete or hidden history, but leaves a failed query undecided', async () => {
	const maintainers = new Set([maintainer]);
	const { api } = mockApi(page([revision(1, owner)], 'next'), page([revision(3, owner)]));
	assert.deepEqual(await checkDeletionAuthors(api, 1, 2, maintainers), { status: 'ineligible' });
	const hidden = mockApi(page([{ ...revision(1, owner), userhidden: true }]));
	assert.deepEqual(await checkDeletionAuthors(hidden.api, 1, 2, maintainers), { status: 'ineligible' });
	const missing = mockApi(page([]));
	assert.deepEqual(await checkDeletionAuthors(missing.api, 1, 2, maintainers), { status: 'ineligible' });
	const failed = mockApi({ error: { code: 'internal_api_error' } });
	assert.deepEqual(await checkDeletionAuthors(failed.api, 1, 2, maintainers), { status: 'unknown' });
	const unconfirmed = mockApi({});
	assert.deepEqual(await checkDeletionAuthors(unconfirmed.api, 1, 2, maintainers), { status: 'unknown' });
	const latest = mockApi(page([], undefined, { lastrevid: 4 }));
	assert.equal(await isCurrentDeletionRevision(latest.api, 1, 2, 'User:Example/Sandbox', 3), false);
	const moved = mockApi(page([], undefined, { title: 'User:Other/Sandbox' }));
	assert.equal(await isCurrentDeletionRevision(moved.api, 1, 2, 'User:Example/Sandbox', 3), false);
});

test('Moegirl drafts preserve the creator rule without requiring a user page title', async () => {
	const options = { ns: 118, title: 'Draft:Example' };
	const { api } = mockApi(
		page([revision(1, owner)], 'next', options),
		page([revision(2, maintainer), revision(3, owner)], undefined, options),
	);
	assert.deepEqual(await checkDeletionAuthors(api, 1, 118, new Set([maintainer])), {
		status: 'eligible', title: 'Draft:Example', revid: 3,
	});
});

test('BWIKI only recognizes direct live nominations', () => {
	assert.equal(findNs2dNomination('{{Template:ns2d}}'), '{{Template:ns2d}}');
	assert.equal(findNs2dNomination('<noinclude>{{ns2d}}</noinclude>'), '{{ns2d}}');
	for (const source of ['<!--{{ns2d}}-->', '<nowiki>{{ns2d}}</nowiki>', '{{other|{{ns2d}}}}', '<includeonly>{{ns2d}}</includeonly>']) {
		assert.equal(findNs2dNomination(source), null, source);
	}
	assert.equal(findNs2dNomination('{{ns2d}}\n{{ns2d}}'), undefined);
});

test('BWIKI reads only the current revision and accepts a direct nomination from its owner', async () => {
	const proven = mockApi(page([revision(3, owner, '{{ns2d}}', 1)], 'older'));
	assert.deepEqual(await checkOwnerNomination(proven.api, 1, findNs2dNomination), { title: 'User:Example/Sandbox', revid: 3 });
	assert.equal(proven.requests.length, 1);
	assert.equal(proven.requests[0].rvlimit, 1);
	assert.equal(proven.requests[0].rvcontinue, undefined);
});

test('BWIKI requires the current revision, owner, and direct nomination to be visible', async () => {
	const marker = '{{ns2d}}';
	for (const response of [
		page([revision(3, 'Other', marker)]),
		page([{ ...revision(3, owner, marker), userhidden: true }]),
		page([{ ...revision(3, owner, marker), texthidden: true }]),
		page([revision(3, owner, '{{other|{{ns2d}}}}')]),
		page([revision(3, owner, marker)], undefined, { lastrevid: 4 }),
		page([]),
	]) {
		const { api } = mockApi(response);
		assert.equal(await checkOwnerNomination(api, 1, findNs2dNomination), undefined);
	}
});

test('talk-page deletion only falls back to revision-guarded blanking on pure permission denial', async () => {
	for (const [codes, expected] of [
		[ ['permissiondenied', 'cantdelete'], 'blank'],
		[ ['missingtitle'], 'missing'],
		[ ['permissiondenied', 'protectedpage'], 'throw'],
		[ ['protectedpage'], 'throw'],
	] as const) {
		const writes: MwApiParams[] = [];
		const api = {
			post: () => Promise.resolve({ data: { query: { userinfo: { rights: ['delete'] } } } }),
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				if (params.action === 'delete') {
					return Promise.reject(new MediaWikiApiError(codes.map((code) => ({ code, text: code }))));
				}
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		const result = saveOrDeleteTalkPage(api, { title: 'Talk:Example', content: ' ', baseRevisionId: 4, allowDelete: true, summary: 'test' });
		if (expected === 'throw') {
			await assert.rejects(result, MediaWikiApiError);
			assert.equal(writes.length, 1);
		} else if (expected === 'missing') {
			assert.deepEqual(await result, { deleted: true, alreadyMissing: true });
			assert.equal(writes.length, 1);
		} else {
			assert.deepEqual(await result, { deleted: false });
			assert.equal(writes.length, 2);
			assert.equal(writes[1].baserevid, 4);
			assert.equal(writes[1].nocreate, true);
			assert.equal(writes[1].text, ' ');
		}
	}
});

test('shared deletion processing retains unknown and changed candidates and rejects only ineligible ones', async () => {
	for (const [responses, expected] of [
		[ [page([revision(1, owner), revision(3, maintainer, '', 1)]), page([], undefined)], ['delete'] ],
		[ [page([revision(1, owner), revision(3, maintainer, '', 1)]), page([], undefined, { lastrevid: 4 })], [] ],
		[ [page([revision(1, 'SomeoneElse')])], ['reject'] ],
		[ [{}], [] ],
	] as const) {
		const { api, requests } = mockApi(...responses);
		const actions: string[] = [];
		await processDeletionCandidates(api, [{ pageid: 1 }], 2, new Set([maintainer]), {
			'delete': (_api, pageid) => {
				assert.equal(pageid, 1);
				actions.push('delete');
				return Promise.resolve();
			},
			reject: (_api, pageid) => {
				assert.equal(pageid, 1);
				actions.push('reject');
				return Promise.resolve();
			},
		});
		assert.deepEqual(actions, expected);
		assert.equal(requests.length, responses.length);
	}
});
