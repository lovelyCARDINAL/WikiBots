import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';

const token = 'github-token-fixture';
process.env.NO_LOCAL_CONFIG = '1';
process.env.GITHUB_TOKEN = token;

const { getHttpStatus, getRepoFile, putRepoFile } = await import('#lib/api/githubContents.ts');
const { pushData, readBrokenFilesBaseline } = await import('#moegirl/lib/broken-file-links-store.ts');
const { fetchGhiaHistory } = await import('#moegirl/lib/maintainer-helper.ts');
type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

test('broken-file cache updates use the SHA even when GitHub omits large file content', async (t) => {
	const payload = { 'File:测试.png': { status: 'missing', time: '2026-11-30T00:00:00Z' } };
	const methods: string[] = [];
	t.mock.method(globalThis, 'fetch', (url: string, init: FetchInit) => {
		assert.equal(url, 'https://api.github.com/repos/lovelyCARDINAL/WikiBots/contents/data/brokenFiles.json');
		const headers = new Headers(init.headers);
		assert.equal(headers.get('authorization'), `Bearer ${token}`);
		assert.equal(headers.get('user-agent'), 'lovelyCARDINAL/WikiBots');
		assert.ok(init.method);
		methods.push(init.method);
		if (init.method === 'GET') {
			assert.equal(headers.get('accept'), 'application/vnd.github.object+json');
			return Response.json({ type: 'file', sha: 'large-file-sha', size: 2_598_614, content: '', encoding: 'none' });
		}
		assert.equal(headers.get('content-type'), 'application/json');
		const { content, sha } = JSON.parse(String(init.body)) as { content: string; sha: string };
		assert.equal(sha, 'large-file-sha');
		assert.deepEqual(JSON.parse(Buffer.from(content, 'base64').toString('utf8')), payload);
		return Response.json({});
	});
	const baseline = await readBrokenFilesBaseline();
	assert.ok(baseline);
	await pushData(payload, baseline);
	assert.deepEqual(methods, ['GET', 'PUT']);
});

test('a GitHub HTTP error retains its status even with an invalid JSON response', async (t) => {
	t.mock.method(globalThis, 'fetch', () => new Response('missing', {
		status: 404,
		headers: { 'Content-Type': 'application/json' },
	}));
	await assert.rejects(getRepoFile('data/missing.json'), (error: unknown) => getHttpStatus(error) === 404);
});

test('transport failures do not expose the authenticated request in logs', async (t) => {
	t.mock.method(globalThis, 'fetch', (_url: string, init: FetchInit) => {
		throw new TypeError('invalid fetch configuration', { cause: init });
	});
	await assert.rejects(getRepoFile('data/time-moegirl.json'), (error: unknown) => {
		assert.match(inspect(error), /GitHub GET data\/time-moegirl.json failed/);
		assert.ok(!inspect(error, { depth: 4 }).includes(token));
		return true;
	});
});

test('GitHub contents reads retry temporary HTTP failures but do not retry valid, wrong-shaped JSON', async (t) => {
	let calls = 0;
	t.mock.method(globalThis, 'fetch', () => {
		switch (++calls) {
			case 1: return new Response('busy', { status: 503, headers: { 'retry-after': '0' } });
			case 2: return new Response('limited', { status: 403, headers: { 'retry-after': '0' } });
			default: return Response.json({ type: 'file', encoding: 'base64', content: 'e30=' });
		}
	});
	await assert.rejects(getRepoFile('data/a.json'), /Unexpected GitHub response/);
	assert.equal(calls, 3);
});

test('a regular GitHub 403 or an explicit rate limit outside the wait budget fails immediately', async (t) => {
	const mock = t.mock.method(globalThis, 'fetch', () => new Response('forbidden', { status: 403 }));
	await assert.rejects(getRepoFile('data/a.json'), (error: unknown) => getHttpStatus(error) === 403);
	assert.equal(mock.mock.callCount(), 1);
	mock.mock.mockImplementation(() => new Response('limited', { status: 429, headers: { 'retry-after': '3000' } }));
	await assert.rejects(getRepoFile('data/a.json'), (error: unknown) => getHttpStatus(error) === 429);
	assert.equal(mock.mock.callCount(), 2);
});

test('GitHub writes are not replayed after an ambiguous response', async (t) => {
	const mock = t.mock.method(globalThis, 'fetch', () => new Response('unavailable', { status: 503 }));
	await assert.rejects(putRepoFile('data/a.json', { message: 'test', content: '{}', sha: 'original' }),
		(error: unknown) => getHttpStatus(error) === 503);
	assert.equal(mock.mock.callCount(), 1);
});

test('broken-file snapshot does not fetch a newer SHA or replay after a conflict', async (t) => {
	const methods: string[] = [];
	t.mock.method(globalThis, 'fetch', (_url: string, init: FetchInit) => {
		methods.push(String(init.method));
		if (init.method === 'GET') {
			return Response.json({ type: 'file', sha: 'snapshot-base' });
		}
		assert.equal((JSON.parse(String(init.body)) as { sha: string }).sha, 'snapshot-base');
		return new Response('conflict', { status: 409 });
	});
	const baseline = await readBrokenFilesBaseline();
	assert.ok(baseline);
	await assert.rejects(pushData({}, baseline), (error: unknown) => getHttpStatus(error) === 409);
	assert.deepEqual(methods, ['GET', 'PUT']);
});

test('valid JSON with the wrong GHIA history schema is not fetched again', async (t) => {
	const mock = t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json([])));
	assert.deepEqual(await fetchGhiaHistory(), {});
	assert.equal(mock.mock.callCount(), 1);
});

test('GitHub primary rate limits wait for the reset on reads, respecting the longer wait signal', async (t) => {
	const now = Date.UTC(2026, 11, 5);
	t.mock.method(Date, 'now', () => now);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	let calls = 0;
	t.mock.method(globalThis, 'fetch', () => ++calls === 1
		? new Response('rate limited', { status: 403, headers: {
			'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 3), 'retry-after': '1',
		} })
		: Response.json({ type: 'file', encoding: 'base64', content: 'e30=', sha: 'updated' }));
	const read = getRepoFile('data/a.json');
	await setImmediate();
	t.mock.timers.tick(2_999);
	await setImmediate();
	assert.equal(calls, 1);
	t.mock.timers.tick(1);
	assert.deepEqual(await read, { content: '{}', sha: 'updated' });
	assert.equal(calls, 2);
});

test('GitHub does not retry primary rate limits outside the wait budget or unrelated 403s', async (t) => {
	const now = Date.UTC(2026, 11, 5);
	t.mock.method(Date, 'now', () => now);
	const mock = t.mock.method(globalThis, 'fetch', () => new Response('rate limited', { status: 429, headers: {
		'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 301), 'retry-after': '0',
	} }));
	await assert.rejects(getRepoFile('data/a.json'), (error: unknown) => getHttpStatus(error) === 429);
	assert.equal(mock.mock.callCount(), 1);
	mock.mock.mockImplementation(() => new Response('forbidden', { status: 403, headers: {
		'x-ratelimit-remaining': '99', 'x-ratelimit-reset': String(now / 1000),
	} }));
	await assert.rejects(getRepoFile('data/a.json'), (error: unknown) => getHttpStatus(error) === 403);
	assert.equal(mock.mock.callCount(), 2);
});
