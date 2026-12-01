import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';

test('updating a checkpoint preserves concurrent changes and never moves backward', async (t) => {
	const oldTime = '2026-11-28T00:00:00Z';
	const updatedTime = '2026-11-30T00:00:00Z';
	const concurrentTime = '2026-11-29T04:00:00Z';
	let times = { 'file-info': oldTime, 'hide-user-log': oldTime };
	let version = 1;
	let writes = 0;
	t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: Parameters<typeof globalThis.fetch>[1]) => {
		const req = input instanceof Request ? input : undefined;
		const url = req?.url ?? String(input);
		const method = req?.method ?? init?.method ?? 'GET';
		const userAgent = req ? req.headers.get('user-agent') : new Headers(init?.headers).get('user-agent');
		assert.equal(userAgent, 'lovelyCARDINAL/WikiBots');
		assert.ok(decodeURIComponent(url).endsWith('/contents/data/time.json'));
		if (method === 'GET') {
			return Response.json({
				type: 'file',
				sha: String(version),
				encoding: 'base64',
				content: Buffer.from(JSON.stringify(times, null, '\t')).toString('base64'),
			});
		}
		assert.equal(method, 'PUT');
		const rawBody = req ? await req.text() : String(init?.body ?? '');
		const { sha, content } = JSON.parse(rawBody) as { sha: string; content: string };
		assert.equal(sha, String(version));
		version++;
		if (++writes === 1) {
			times['hide-user-log'] = concurrentTime;
			return Response.json({ message: 'conflict' }, { status: 409 });
		}
		times = JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as typeof times;
		return Response.json({});
	});

	const { editTimeData, getTimeData } = await import('#lib/runtime/lastTime.ts');
	assert.equal((await getTimeData('file-info'))['file-info'], oldTime);
	await editTimeData('file-info', updatedTime);
	await editTimeData('file-info', oldTime);
	assert.deepEqual(times, { 'file-info': updatedTime, 'hide-user-log': concurrentTime });
	assert.equal(writes, 2);
});
