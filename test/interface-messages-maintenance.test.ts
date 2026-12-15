import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { planGadgetMessages, readGadgetMessagePages } from '#moegirl/lib/interface-messages-maintenance.ts';
import { syncMissingMessageNotice, updateMissingMessageNotice, type MissingMessages } from '#moegirl/lib/missing-message.ts';

const owner = 'interface-messages-maintenance';
const updateGadgetMessageNotice = (content: string, missing: MissingMessages) => updateMissingMessageNotice(content, missing, owner);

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

test('removing a reminder uses the same blank talk-page rules as Invalid CGroup', async () => {
	const root = 'MediaWiki:Gadget-A';
	const title = 'MediaWiki talk:Gadget-A';
	const notice = updateGadgetMessageNotice('', { zh: [root] });
	for (const [content, rights, expected] of [
		[notice, ['delete'], 'delete'],
		[notice, [], 'edit'],
		[`${notice}\nExisting discussion`, ['delete'], 'edit'],
	] as const) {
		const writes: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => Promise.resolve({ data: { query: params.meta === 'userinfo'
				? { userinfo: { rights } }
				: { pages: [{ lastrevid: 9, revisions: [{ slots: { main: { content } } }] }] } } }),
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: params.action === 'delete' ? { 'delete': { title } } : { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await syncMissingMessageNotice(api, root, {}, { owner, deleteEmptyTalkPage: true });
		assert.deepEqual(writes.map(({ action }) => action), [expected]);
		assert.equal(writes[0].title, title);
		if (expected === 'edit') {
			assert.equal(writes[0].baserevid, 9);
			assert.equal(writes[0].text, content.includes('Existing discussion') ? 'Existing discussion' : '');
		}
	}
});
