import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zhapi } from '#moegirl/lib/broken-file-links-client.ts';
import { buildIndexText, volumeText } from '#moegirl/lib/broken-file-links-format.ts';
import { editPage } from '#moegirl/lib/broken-file-links-store.ts';

function json(data: object, status = 200): Response {
	return Response.json(data, { status, headers: { 'retry-after': '0' } });
}

test('broken-file report treats a replay conflict as success only when the saved text matches', async (t) => {
	const plain = 'expected report wikitext';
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

	const cases = [
		{ name: 'the previous attempt committed', intended: plain, saved: plain, ok: true },
		{ name: 'the current text differs', intended: plain, saved: 'different wikitext', ok: false },
		{ name: 'the page is missing', intended: plain, ok: false },
		{ name: 'the current revision cannot be read', intended: plain, unreadable: true, ok: false },
		{ name: 'volume matches after subst:#time expansion', intended: volume, saved: expandSubstTime(volume), ok: true },
		{ name: 'index matches after subst:#time expansion', intended: index, saved: expandSubstTime(index), ok: true },
		{ name: 'volume differs in table content', intended: volume, saved: expandSubstTime(volume).replace('Missing.png', 'Other.png'), ok: false },
	];
	for (const { name, intended, saved, unreadable, ok } of cases) {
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
					assert.equal(String(params.get('text')).replace(/\r\n/g, '\n'), intended);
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
				if (unreadable) {
					return json({ errors: [{ code: 'readapidenied', text: 'Cannot read page' }] }, 403);
				}
				const page = saved === undefined ? { missing: true } : { revisions: [{ slots: { main: { content: saved } } }] };
				return json({ query: { pages: [page] } });
			};

			assert.equal(await editPage({ pageid: '456', text: intended, summary: 'mock report' }), ok);
			assert.equal(edits, 2);
			assert.equal(reads, 2);
		});
	}
});

test('broken-file reports treat a fulfilled protected response as a skip without extra requests', async (t) => {
	const warning = t.mock.method(console, 'warn', () => {});
	const read = t.mock.method(zhapi, 'post', () => Promise.resolve({
		data: { query: { pages: [{ revisions: [{ revid: 123 }] }] } },
	}));
	const write = t.mock.method(zhapi, 'postWithToken', () => Promise.resolve({
		data: { errors: [{ code: 'cascadeprotected', text: 'Report is protected' }] },
	}));
	assert.equal(await editPage({ pageid: '456', text: 'report', summary: 'mock report' }), undefined);
	assert.equal(read.mock.callCount(), 1);
	assert.equal(write.mock.callCount(), 1);
	assert.match(String(warning.mock.calls[0]?.arguments[0]), /pageid=456.*cascadeprotected/u);
});
