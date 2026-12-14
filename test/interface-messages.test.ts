import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { buildInterfaceMessagePageGroup, fetchInterfaceMessagePages, readGadgetNamesBySite, readSharedGadgetNames } from '#moegirl/lib/interface-messages.ts';

test('interface message reads batch unique titles and preserve continued revisions and normalized aliases', async () => {
	const titles = ['MediaWiki:With_underscore', ...Array.from({ length: 500 }, (_, i) => `MediaWiki:Gadget-test-${i}`)];
	const normalizedTitle = 'MediaWiki:With underscore';
	const withRevision = { title: normalizedTitle, revisions: [{ content: 'content', timestamp: '2026-12-11T07:10:32Z' }] };
	const calls: Array<{ titles: string[]; continuation: unknown; rvprop: unknown }> = [];
	const api = {
		post: (params: MwApiParams) => {
			const batch = params.titles as string[];
			assert.equal(params.prop, 'revisions');
			assert.ok(batch.length <= 500);
			calls.push({ titles: batch, continuation: params.rvcontinue, rvprop: params.rvprop });
			if (batch.length === 1) {
				return Promise.resolve({ data: { query: { pages: [{ title: batch[0], missing: true }] } } });
			}
			if (params.rvcontinue) {
				return Promise.resolve({ data: { query: { pages: [withRevision] } } });
			}
			return Promise.resolve({
				data: {
					'continue': { 'continue': '||', rvcontinue: 'next' },
					query: {
						normalized: [{ from: titles[0], to: normalizedTitle }],
						pages: [{ title: normalizedTitle }],
					},
				},
			});
		},
	} as unknown as MediaWikiApi;

	const found = await fetchInterfaceMessagePages(api, [...titles, titles[0]], 'timestamp|content');
	assert.deepEqual(calls.map(({ titles: batch }) => batch.length), [500, 500, 1]);
	assert.deepEqual(calls.map(({ continuation }) => continuation), [undefined, 'next', undefined]);
	assert.ok(calls.every(({ rvprop }) => rvprop === 'timestamp|content'));
	assert.deepEqual(found.get(titles[0]), withRevision);
	assert.deepEqual(found.get(titles[500]), { title: titles[500], missing: true });
});

test('target interface message reads preserve content-only queries and skip empty batches', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			calls.push(params);
			return Promise.resolve({ data: { query: { pages: [] } } });
		},
	} as unknown as MediaWikiApi;
	assert.equal((await fetchInterfaceMessagePages(api, [], 'content')).size, 0);
	await fetchInterfaceMessagePages(api, ['MediaWiki:Gadget-test'], 'content');
	assert.deepEqual(calls, [{ prop: 'revisions', titles: ['MediaWiki:Gadget-test'], rvprop: 'content' }]);
});

test('only gadgets defined on both sites supply gadget message titles, ignoring legacy gadget and widget config', async (t) => {
	const repo = await mkdtemp(path.join(tmpdir(), 'interface-messages-'));
	t.after(() => rm(repo, { recursive: true, force: true }));
	for (const [name, sites] of [
		['shared', 'zh, commons'],
		['zh-only', 'zh'],
		['commons-only', 'commons'],
	]) {
		const directory = path.join(repo, 'src', 'gadgets', name);
		await mkdir(directory, { recursive: true });
		await writeFile(path.join(directory, 'definition.yaml'), `_sites: [${sites}]\n`);
	}
	const gadgetNames = await readSharedGadgetNames(repo);
	assert.deepEqual(gadgetNames, ['shared']);
	const legacy = {
		Gadget: { exclude: ['shared'], site: [] },
		Widget: { title: ['Widget:OldWidget'], site: ['cm' as const] },
		Abusefilter: { title: ['Abusefilter-warning-example'], site: ['cm' as const] },
		Titleblacklist: { title: ['Titleblacklist-example'], site: ['cm' as const] },
	};
	const groups = buildInterfaceMessagePageGroup(gadgetNames, legacy);
	assert.equal(groups.length, 18);
	assert.deepEqual(groups[0], ['MediaWiki:Gadget-shared', 'Gadget', ['cm'] ]);
	assert.deepEqual(groups[5], ['MediaWiki:Gadget-shared/zh-hk', 'Gadget', ['cm'] ]);
	assert.deepEqual(groups[6], ['MediaWiki:Abusefilter-warning-example', 'Abusefilter', ['cm'] ]);
	assert.deepEqual(groups[12], ['MediaWiki:Titleblacklist-example', 'Titleblacklist', ['cm'] ]);
});

test('both jobs can use the same definition snapshot without a local checkout', async () => {
	const repo = '/nonexistent-interface-source';
	const snapshot = JSON.stringify({ zh: ['shared', 'zh-only'], commons: ['shared', 'commons-only'] });
	assert.deepEqual(await readSharedGadgetNames(repo, snapshot), ['shared']);
	assert.deepEqual((await readGadgetNamesBySite(repo, snapshot)).commons, ['shared', 'commons-only']);
	await assert.rejects(readGadgetNamesBySite(repo, ''), SyntaxError);
	await assert.rejects(readGadgetNamesBySite(repo, '{"zh":["shared"],"commons":[]}'), /无效的小工具定义清单/);
});
