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
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		assert.ok(input.endsWith('/contents/data/time-moegirl.json'));
		if (init.method === 'GET') {
			return Response.json({
				type: 'file',
				sha: String(version),
				encoding: 'base64',
				content: Buffer.from(JSON.stringify(times, null, '\t')).toString('base64'),
			});
		}
		assert.equal(init.method, 'PUT');
		const { sha, content } = JSON.parse(String(init.body)) as { sha: string; content: string };
		assert.equal(sha, String(version));
		version++;
		if (++writes === 1) {
			times['hide-user-log'] = concurrentTime;
			return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } });
		}
		times = JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as typeof times;
		return Response.json({});
	});

	const { editTimeData, getTimeData } = await import('#lib/runtime/lastTime.ts');
	assert.equal((await getTimeData('file-info'))['file-info'], oldTime);
	await editTimeData('file-info', updatedTime);
	await editTimeData('file-info', oldTime);
	assert.deepEqual(times, { 'file-info': updatedTime, 'hide-user-log': concurrentTime });
	assert.deepEqual(await getTimeData(), times);
	assert.equal(writes, 2);
});

test('getTimePath resolves site-specific checkpoint files including time-qiuwen.json', async (t) => {
	const updatedTime = '2026-12-01T12:00:00Z';
	let times: Record<string, string> = {};
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		assert.ok(input.endsWith('/contents/data/time-qiuwen.json'));
		if (init.method === 'GET') {
			return Response.json({
				type: 'file',
				sha: 'qw-sha-1',
				encoding: 'base64',
				content: Buffer.from(JSON.stringify(times)).toString('base64'),
			});
		}
		const { content } = JSON.parse(String(init.body)) as { content: string };
		times = JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as Record<string, string>;
		return Response.json({});
	});

	const { editTimeData, getTimeData, getTimePath } = await import('#lib/runtime/lastTime.ts');
	const qiuwenPath = getTimePath('qiuwen');
	assert.equal(qiuwenPath, 'data/time-qiuwen.json');
	assert.deepEqual(await getTimeData(undefined, qiuwenPath), {});
	await editTimeData('fix-anchor', updatedTime, qiuwenPath);
	assert.deepEqual(times, { 'fix-anchor': updatedTime });
});

test('a related pending update is merged even after another run moves the checkpoint ahead', async (t) => {
	const window = '2026-11-28T00:00:00Z';
	const requested = '2026-11-30T00:00:00Z';
	const newer = '2026-12-01T00:00:00Z';
	const ours = 'fix-anchor:deferred:run-a:Topic';
	const other = 'fix-anchor:deferred:run-b:Topic';
	let times: Record<string, string> = { 'fix-anchor': requested };
	let writes = 0;
	t.mock.method(globalThis, 'fetch', (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		assert.ok(url.endsWith('/contents/data/time-qiuwen.json'));
		if (init.method === 'GET') {
			return Response.json({
				type: 'file', sha: String(writes + 1), encoding: 'base64',
				content: Buffer.from(JSON.stringify(times)).toString('base64'),
			});
		}
		assert.equal(init.method, 'PUT');
		const { sha, content } = JSON.parse(String(init.body)) as { sha: string; content: string };
		assert.equal(sha, String(writes + 1));
		if (++writes === 1) {
			times = { 'fix-anchor': newer, [other]: window };
			return new Response('conflict', { status: 409 });
		}
		times = JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as Record<string, string>;
		return Response.json({});
	});
	const { editTimeData } = await import('#lib/runtime/lastTime.ts');
	const recordPending = (stored: Record<string, string>) => {
		stored[ours] = window;
	};
	await editTimeData('fix-anchor', requested, 'data/time-qiuwen.json', recordPending);
	await editTimeData('fix-anchor', requested, 'data/time-qiuwen.json', recordPending);
	assert.deepEqual(times, { 'fix-anchor': newer, [other]: window, [ours]: window });
	assert.equal(writes, 2);
});
