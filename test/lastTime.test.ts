import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { dump, load } from 'js-yaml';

test('updating a checkpoint preserves concurrent changes and never moves backward', async (t) => {
	const oldTime = '2026-11-28T00:00:00Z';
	const updatedTime = '2026-11-30T00:00:00Z';
	const concurrentTime = '2026-11-29T04:00:00Z';
	let times = { 'file-info': oldTime, 'hide-user-log': oldTime };
	let version = 1;
	let writes = 0;
	t.mock.method(globalThis, 'fetch', (input: string, init: { method: string; body?: unknown }) => {
		assert.ok(decodeURIComponent(input).endsWith('/contents/data/time.yaml'));
		if (init.method === 'GET') {
			return Promise.resolve(Response.json({
				type: 'file',
				sha: String(version),
				encoding: 'base64',
				content: Buffer.from(dump(times)).toString('base64'),
			}));
		}
		assert.equal(init.method, 'PUT');
		const { sha, content } = JSON.parse(String(init.body)) as { sha: string; content: string };
		assert.equal(sha, String(version));
		version++;
		if (++writes === 1) {
			times['hide-user-log'] = concurrentTime;
			return Promise.resolve(Response.json({ message: 'conflict' }, { status: 409 }));
		}
		times = load(Buffer.from(content, 'base64').toString('utf8')) as typeof times;
		return Promise.resolve(Response.json({}));
	});

	const { editTimeData, getTimeData } = await import('../src/utils/common/lastTime.ts');
	assert.equal((await getTimeData('file-info'))['file-info'], oldTime);
	await editTimeData('file-info', updatedTime);
	await editTimeData('file-info', oldTime);
	assert.deepEqual(times, { 'file-info': updatedTime, 'hide-user-log': concurrentTime });
	assert.equal(writes, 2);
});
