import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { notifyGadgetMessage } from '#moegirl/interface-messages-maintenance.ts';
import { planGadgetMessages, readGadgetMessagePages, updateGadgetMessageNotice } from '#moegirl/lib/interface-messages-maintenance.ts';

test('queries all MediaWiki:Gadget- pages including continuations', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: params.apcontinue
				? { query: { allpages: [{ pageid: 2, title: 'MediaWiki:Gadget-A/zh-hk' }] } }
				: {
					query: { allpages: [{ pageid: 1, title: 'MediaWiki:Gadget-A' }] },
					'continue': { 'continue': '-||', apcontinue: 'Gadget-A/zh-hk' },
				} });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual((await readGadgetMessagePages(api)).map(({ pageid }) => pageid), [1, 2]);
	assert.deepEqual(calls[0], {
		list: 'allpages', apnamespace: 8, apprefix: 'Gadget-', aplimit: 'max', formatversion: 2,
	});
	assert.equal(calls[1].apcontinue, 'Gadget-A/zh-hk');
});

test('one missing variant is enough; only orphan description pages are removal candidates', () => {
	const pages = [
		'MediaWiki:Gadget-Shared name',
		'MediaWiki:Gadget-Shared name/zh-hans',
		'MediaWiki:Gadget-Shared name/zh-cn',
		'MediaWiki:Gadget-Shared name/zh-hant',
		'MediaWiki:Gadget-Shared name/zh-tw',
		'MediaWiki:Gadget-LiveOnly/zh-cn',
		'MediaWiki:Gadget-Old',
		'MediaWiki:Gadget-Old/zh-hk',
		'MediaWiki:Gadget-Old.js',
		'MediaWiki:Gadget-Old.css',
		'MediaWiki:Gadget-Old.json',
		'MediaWiki:Gadget-Old/documentation',
		'MediaWiki:Gadget-section-browsing/zh-cn',
	].map((title, i) => ({ title, pageid: i + 1 }));
	const plan = planGadgetMessages(['Shared_name'], ['LiveOnly'], pages);
	assert.deepEqual([...plan.missing], [ ['MediaWiki:Gadget-Shared name', ['MediaWiki:Gadget-Shared name/zh-hk'] ] ]);
	assert.deepEqual(plan.unused, pages.slice(6, 8));
});

test('maintains a single owned reminder and leaves other uses of the shared template alone', () => {
	const content = '{{Missing message|pages=Other}}\n== Discussion ==\nHello';
	const missing = { zh: ['MediaWiki:Gadget-A/zh-hk'], commons: ['MediaWiki:Gadget-A'] };
	const result = updateGadgetMessageNotice(content, missing);
	assert.match(result, /\[\[:MediaWiki:Gadget-A\/zh-hk\|/);
	assert.match(result, /\[\[:cm:MediaWiki:Gadget-A\|/);
	assert.equal(updateGadgetMessageNotice(result, missing), result);
	const partial = updateGadgetMessageNotice(result, { zh: missing.zh });
	assert.doesNotMatch(partial, /\|commons=/);
	assert.equal(updateGadgetMessageNotice(partial, {}), content);
	assert.equal(updateGadgetMessageNotice(content, {}), content);
});

test('deletes only a bot-created, single-revision notice page; preserves other histories', async () => {
	const root = 'MediaWiki:Gadget-A';
	const title = 'MediaWiki talk:Gadget-A';
	const missing = { zh: [root] };
	const created = updateGadgetMessageNotice('', missing, true);
	assert.equal(updateGadgetMessageNotice(created, missing), created);
	const bot = 'Bot';
	for (const [content, parentid, user, rechecked, expected] of [
		[created, 0, bot, 9, 'delete'],
		[created, 0, bot, 10, undefined],
		[created, 8, bot, 9, 'edit'],
		[created, 0, 'Human', 9, 'edit'],
		[updateGadgetMessageNotice('', missing), 0, bot, 9, 'edit'],
		[`${created}\nExisting discussion`, 0, bot, 9, 'edit'],
	] as const) {
		const writes: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => Promise.resolve({ data: { query: {
				userinfo: { id: 1, name: bot },
				pages: params.pageids
					? [{ title, pageid: 42, lastrevid: rechecked }]
					: [{ title, pageid: 42, lastrevid: 9, revisions: [{
						revid: 9, parentid, user, slots: { main: { content } },
					}] }],
			} } }),
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: params.action === 'delete' ? { 'delete': { title } } : { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await notifyGadgetMessage(api, root, {});
		assert.deepEqual(writes.map(({ action }) => action), expected ? [expected] : []);
		if (expected === 'delete') {
			assert.equal(writes[0].pageid, 42);
		} else if (expected === 'edit') {
			assert.equal(writes[0].baserevid, 9);
		}
	}
});
