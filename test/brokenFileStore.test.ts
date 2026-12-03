import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zhapi } from '#moegirl/report/broken-file-links/client.ts';
import { buildIndexText, volumeText } from '#moegirl/report/broken-file-links/format.ts';
import { editPage } from '#moegirl/report/broken-file-links/store.ts';

function json(data: object, status = 200): Response {
	return Response.json(data, { status, headers: { 'retry-after': '0' } });
}

test('broken-file report checks the current text when a replay conflicts', async (t) => {
	const intended = 'expected report wikitext';
	const cases = [
		{ name: 'the previous attempt committed', page: { revisions: [{ slots: { main: { content: intended } } }] }, ok: true },
		{ name: 'the current text differs', page: { revisions: [{ slots: { main: { content: 'different wikitext' } } }] }, ok: false },
		{ name: 'the page is missing', page: { missing: true }, ok: false },
		{ name: 'the current revision cannot be read', page: undefined, ok: false },
	];
	for (const { name, page, ok } of cases) {
		await t.test(name, async (t) => {
			let reads = 0;
			let edits = 0;
			const configs = zhapi.config.fexiosConfigs;
			const originalFetch = configs.fetch;
			t.after(() => {
				configs.fetch = originalFetch;
			});
			configs.fetch = async (request) => {
				assert.ok(request instanceof Request);
				if (request.method === 'GET') {
					return json({ query: { tokens: { csrftoken: 'mock-token' } } });
				}
				const params = await request.formData();
				if (params.get('action') === 'edit') {
					assert.equal(params.get('baserevid'), '123');
					assert.equal(params.get('text'), intended);
					return ++edits === 1
						? json({}, 503)
						: json({ errors: [{ code: 'editconflict', text: 'Edit conflict' }] });
				}

				assert.equal(params.get('prop'), 'revisions');
				assert.equal(params.get('pageids'), '456');
				if (++reads === 1) {
					assert.equal(params.get('rvprop'), 'ids');
					return json({ query: { pages: [{ revisions: [{ revid: 123 }] }] } });
				}
				assert.equal(params.get('rvprop'), 'content');
				assert.equal(params.get('rvslots'), 'main');
				return page
					? json({ query: { pages: [page] } })
					: json({ errors: [{ code: 'readapidenied', text: 'Cannot read page' }] }, 403);
			};

			assert.equal(await editPage({ pageid: '456', text: intended, summary: 'mock report' }), ok);
			assert.equal(edits, 2);
			assert.equal(reads, 2);
		});
	}
});

test('broken-file report tolerates MediaWiki subst:#time expansion during conflict verification', async (t) => {
	const volume = volumeText({
		type: '图像',
		index: 1,
		total: 1,
		blocks: ['|[[Example]]\n|data-sort-value="0"|（主）\n|[[cm:Missing.png|Missing.png]]||missing\n|-\n'],
		indexTitle: '萌娘百科:受损文件详细信息',
	});
	const index = buildIndexText({
		stats: [{ type: '图像', files: 1, pages: 1, volumes: ['萌娘百科:受损文件详细信息/图像'] }],
		totalPages: 1,
		totalFiles: 1,
	});
	const expandSubstTime = (text: string) => text.replace(
		/^\* 生成时间：[^\n]*$/m,
		'* 生成时间：2026年12月3日 (四) 19:20 (CST)｜2026年12月3日 (四) 11:20 (UTC)',
	);

	for (const { name, intended, saved, ok } of [
		{ name: 'volume matches after PST timestamp expansion', intended: volume, saved: expandSubstTime(volume), ok: true },
		{ name: 'index matches after PST timestamp expansion', intended: index, saved: expandSubstTime(index), ok: true },
		{ name: 'volume differs in table content', intended: volume, saved: expandSubstTime(volume).replace('Missing.png', 'Other.png'), ok: false },
	]) {
		await t.test(name, async (t) => {
			let reads = 0;
			let edits = 0;
			const configs = zhapi.config.fexiosConfigs;
			const originalFetch = configs.fetch;
			t.after(() => {
				configs.fetch = originalFetch;
			});
			configs.fetch = async (request) => {
				assert.ok(request instanceof Request);
				if (request.method === 'GET') {
					return json({ query: { tokens: { csrftoken: 'mock-token' } } });
				}
				const params = await request.formData();
				if (params.get('action') === 'edit') {
					return ++edits === 1
						? json({}, 503)
						: json({ errors: [{ code: 'editconflict', text: 'Edit conflict' }] });
				}
				if (++reads === 1) {
					return json({ query: { pages: [{ revisions: [{ revid: 123 }] }] } });
				}
				return json({ query: { pages: [{ revisions: [{ slots: { main: { content: saved } } }] }] } });
			};

			assert.equal(await editPage({ pageid: '456', text: intended, summary: 'mock report' }), ok);
			assert.equal(edits, 2);
			assert.equal(reads, 2);
		});
	}
});
