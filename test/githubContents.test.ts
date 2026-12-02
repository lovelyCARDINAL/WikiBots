import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { test } from 'node:test';
import { inspect } from 'node:util';

const token = 'github-token-fixture';
process.env.NO_LOCAL_CONFIG = '1';
process.env.GITHUB_TOKEN = token;

const { getHttpStatus, getRepoFile } = await import('#lib/api/githubContents.ts');
const { pushData } = await import('#moegirl/report/broken-file-links/store.ts');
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
	assert.equal(await pushData(payload), true);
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
		throw new TypeError('fetch failed', { cause: init });
	});
	await assert.rejects(getRepoFile('data/time-moegirl.json'), (error: unknown) => {
		assert.match(inspect(error), /GitHub GET data\/time-moegirl.json failed/);
		assert.ok(!inspect(error, { depth: 4 }).includes(token));
		return true;
	});
});
