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

test('site-specific checkpoints read and advance on the time branch without redundant writes', async (t) => {
	const previousTime = '2026-12-01T12:00:00Z';
	const updatedTime = '2026-12-02T12:00:00Z';
	let timestamp = previousTime;
	let writes = 0;
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		if (init.method === 'GET') {
			assert.ok(input.endsWith('/contents/qiuwen/fix-anchor.txt?ref=time'));
			return Response.json({
				type: 'file',
				sha: 'qw-sha-1',
				encoding: 'base64',
				content: Buffer.from(`${timestamp}\n`).toString('base64'),
			});
		}
		assert.equal(init.method, 'PUT');
		assert.ok(input.endsWith('/contents/qiuwen/fix-anchor.txt'));
		const { branch, content, sha } = JSON.parse(String(init.body)) as { branch: string; content: string; sha: string };
		assert.equal(branch, 'time');
		assert.equal(sha, 'qw-sha-1');
		writes++;
		timestamp = Buffer.from(content, 'base64').toString('utf8').trim();
		return Response.json({});
	});

	const { editTimeData, getTimeData, getTimePath } = await import('#lib/runtime/lastTime.ts');
	assert.equal(getTimePath('file-info', 'moegirl'), 'moegirl/file-info.txt');
	assert.equal(getTimePath('fix-anchor', 'qiuwen'), 'qiuwen/fix-anchor.txt');
	assert.deepEqual(await getTimeData('fix-anchor', 'qiuwen'), { 'fix-anchor': previousTime });
	await editTimeData('fix-anchor', previousTime, 'qiuwen');
	assert.equal(writes, 0);
	await editTimeData('fix-anchor', updatedTime, 'qiuwen');
	assert.equal(writes, 1);
	assert.deepEqual(await getTimeData('fix-anchor', 'qiuwen'), { 'fix-anchor': updatedTime });
});
