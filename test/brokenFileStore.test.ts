import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zhapi } from '#moegirl/report/broken-file-links/client.ts';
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
