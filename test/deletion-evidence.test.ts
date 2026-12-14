import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { checkOwnerNomination, checkDeletionAuthors, isCurrentDeletionRevision } from '#lib/wiki/deletionEvidence.ts';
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

test('Moegirl fails closed for incomplete/hidden history and rejects changed or moved pages', async () => {
	const maintainers = new Set([maintainer]);
	const { api } = mockApi(page([revision(1, owner)], 'next'), page([revision(3, owner)]));
	assert.deepEqual(await checkDeletionAuthors(api, 1, 2, maintainers), { status: 'unknown' });
	const hidden = mockApi(page([{ ...revision(1, owner), userhidden: true }]));
	assert.deepEqual(await checkDeletionAuthors(hidden.api, 1, 2, maintainers), { status: 'unknown' });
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

test('BWIKI checks who added the current marker, not the last editor', async () => {
	const marker = '{{ns2d}}';
	const proven = mockApi(
		page([]),
		page([revision(3, 'Other', `${marker }\nCopyedit`)], 'next'),
		page([revision(2, owner, marker), revision(1, 'Other')]),
	);
	assert.deepEqual(await checkOwnerNomination(proven.api, 1, findNs2dNomination), { title: 'User:Example/Sandbox', revid: 3 });
	assert.equal(proven.requests[2].rvcontinue, 'next');
	const notProven = mockApi(page([]), page([revision(3, owner, marker), revision(2, 'Other', marker), revision(1, owner)]));
	assert.equal(await checkOwnerNomination(notProven.api, 1, findNs2dNomination), undefined);
});

test('BWIKI rejects missing parents, hidden content and changed markers', async () => {
	const marker = '{{ns2d}}';
	for (const revisions of [
		[revision(3, owner, marker), revision(1, owner)],
		[revision(3, owner, marker), { ...revision(2, owner), texthidden: true }],
		[revision(3, owner, marker), revision(2, owner, '{{ns2d|changed}}'), revision(1, owner)],
		[revision(3, owner, marker)],
	]) {
		const { api } = mockApi(page([]), page(revisions));
		assert.equal(await checkOwnerNomination(api, 1, findNs2dNomination), undefined);
	}
});
