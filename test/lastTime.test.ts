import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';

test('a task reads and writes its own text checkpoint without moving backward', async (t) => {
	const oldTime = '2026-11-28T00:00:00Z';
	const updatedTime = '2026-11-30T00:00:00Z';
	const concurrentTime = '2026-11-29T04:00:00Z';
	let timestamp = oldTime;
	let version = 1;
	let writes = 0;
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		if (init.method === 'GET') {
			assert.ok(input.endsWith('/contents/moegirl/file-info.txt?ref=time'));
			return Response.json({
				type: 'file',
				sha: String(version),
				encoding: 'base64',
				content: Buffer.from(`${timestamp}\n`).toString('base64'),
			});
		}
		assert.equal(init.method, 'PUT');
		assert.ok(input.endsWith('/contents/moegirl/file-info.txt'));
		const { sha, content, branch } = JSON.parse(String(init.body)) as { sha: string; content: string; branch: string };
		assert.equal(branch, 'time');
		assert.equal(sha, String(version));
		version++;
		if (++writes === 1) {
			timestamp = concurrentTime;
			return new Response('conflict', { status: 409, headers: { 'Content-Type': 'application/json' } });
		}
		assert.equal(Buffer.from(content, 'base64').toString('utf8'), `${updatedTime}\n`);
		timestamp = updatedTime;
		return Response.json({});
	});

	const { editTimeData, getTimeData } = await import('#lib/runtime/lastTime.ts');
	assert.equal((await getTimeData('file-info'))['file-info'], oldTime);
	await editTimeData('file-info', updatedTime);
	await editTimeData('file-info', oldTime);
	assert.deepEqual(await getTimeData('file-info'), { 'file-info': updatedTime });
	assert.equal(writes, 2);
});

test('a missing checkpoint is initialized from the latest legacy file with only its own keys', async (t) => {
	const updatedTime = '2026-12-01T12:00:00Z';
	const deferred = 'fix-anchor:pending:Topic';
	let times: Record<string, string> | undefined;
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		if (input.endsWith('/contents/data/time-qiuwen.json?ref=main')) {
			assert.equal(init.method, 'GET');
			return Response.json({
				type: 'file', sha: 'legacy-sha', encoding: 'base64',
				content: Buffer.from(JSON.stringify({ 'fix-anchor': updatedTime, [deferred]: updatedTime, unrelated: updatedTime })).toString('base64'),
			});
		}
		if (init.method === 'GET') {
			assert.ok(input.endsWith('/contents/qiuwen/fix-anchor.json?ref=time'));
			if (!times) {
				return new Response(null, { status: 404 });
			}
			return Response.json({
				type: 'file',
				sha: 'qw-sha-1',
				encoding: 'base64',
				content: Buffer.from(JSON.stringify(times)).toString('base64'),
			});
		}
		assert.equal(init.method, 'PUT');
		assert.ok(input.endsWith('/contents/qiuwen/fix-anchor.json'));
		const { branch, content, sha } = JSON.parse(String(init.body)) as { branch: string; content: string; sha?: string };
		assert.equal(branch, 'time');
		assert.equal(sha, undefined);
		times = JSON.parse(Buffer.from(content, 'base64').toString('utf8')) as Record<string, string>;
		return Response.json({});
	});

	const { editTimeData, getTimeData, getTimePath } = await import('#lib/runtime/lastTime.ts');
	assert.equal(getTimePath('fix-anchor', 'qiuwen'), 'qiuwen/fix-anchor.json');
	assert.deepEqual(await getTimeData('fix-anchor', 'qiuwen'), { 'fix-anchor': updatedTime, [deferred]: updatedTime });
	await editTimeData('fix-anchor', updatedTime, 'qiuwen');
	assert.deepEqual(times, { 'fix-anchor': updatedTime, [deferred]: updatedTime });
	assert.deepEqual(await getTimeData('fix-anchor', 'qiuwen'), times);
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
		if (init.method === 'GET') {
			assert.ok(url.endsWith('/contents/qiuwen/fix-anchor.json?ref=time'));
			return Response.json({
				type: 'file', sha: String(writes + 1), encoding: 'base64',
				content: Buffer.from(JSON.stringify(times)).toString('base64'),
			});
		}
		assert.equal(init.method, 'PUT');
		assert.ok(url.endsWith('/contents/qiuwen/fix-anchor.json'));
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
	await editTimeData('fix-anchor', requested, 'qiuwen', recordPending);
	await editTimeData('fix-anchor', requested, 'qiuwen', recordPending);
	assert.deepEqual(times, { 'fix-anchor': newer, [other]: window, [ours]: window });
	assert.equal(writes, 2);
});
