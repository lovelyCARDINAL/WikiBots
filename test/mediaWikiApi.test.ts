import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FexiosResponseError } from 'fexios';
import { createApi } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { BotMediaWikiApi, isGlobalReadDenied } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { getAbuseFilterDetails, submitAbuseFilterForm } from '#moegirl/abuse-filter/abuseFilter.ts';
import { safePost } from '#moegirl/report/broken-file-links/client.ts';

const endpoint = 'https://wiki.example.invalid/api.php';
const retryOptions = { retry: 3, retryDelay: 0, onRetry: () => {} };

function json(data: object, status = 200): Response {
	return Response.json(data, { status, headers: { 'retry-after': '0' } });
}

function html(body: string, status = 200): Response {
	return new Response(body, { status, headers: { 'content-type': 'text/html', 'retry-after': '0' } });
}

function client(fetch: typeof globalThis.fetch): BotMediaWikiApi {
	return new BotMediaWikiApi({ baseURL: endpoint, fexiosConfigs: { fetch } });
}

test('BWIKI login sends the configured cookie alongside the session cookie', async (t) => {
	const api = createApi('bwiki:valorant');
	const fetch = t.mock.fn((request: Request | string | URL) => {
		assert.ok(request instanceof Request);
		const cookies = request.headers.get('cookie')?.split('; ');
		if (request.method === 'GET') {
			assert.deepEqual(cookies, ['SESSDATA=INVALID']);
			return Promise.resolve(Response.json({ query: { tokens: { logintoken: 'test-token' } } }, {
				headers: { 'set-cookie': 'gamecenter_wiki__session=test-session; Path=/' },
			}));
		}
		assert.equal(request.method, 'POST');
		assert.deepEqual(new Set(cookies), new Set(['SESSDATA=INVALID', 'gamecenter_wiki__session=test-session']));
		return Promise.resolve(json({ login: { result: 'Success', lguserid: 1, lgusername: 'test-bot' } }));
	});

	api.config.fexiosConfigs.fetch = fetch;
	const result = await api.login('test-bot@bot', 'test-password', undefined, { retry: 1 });
	assert.equal(result.result, 'Success');
	assert.equal(fetch.mock.callCount(), 2);
});

test('read-only queries retry gateway, invalid and empty JSON, and maxlag errors but stop on HTTP 403', async () => {
	let requests = 0;
	const api = client(() => {
		switch (++requests) {
			case 1: return Promise.resolve(html('<h1>Gateway error</h1>', 502));
			case 2: return Promise.resolve(html('<html>Maintenance</html>', 200));
			case 3: return Promise.resolve(new Response(null, { headers: { 'content-type': 'application/json' } }));
			case 4: return Promise.resolve(json({ errors: [{ code: 'maxlag', text: 'Database lag' }] }));
			default: return Promise.resolve(json({ query: { pages: [] } }));
		}
	});
	const response = await api.post<{ query: { pages: unknown[] } }>({ prop: 'info' }, { ...retryOptions, retry: 5 });
	assert.deepEqual(response.data.query.pages, []);
	assert.equal(requests, 5);

	requests = 0;
	const denied = client(() => {
		requests++;
		return Promise.resolve(html('<h1>Forbidden</h1>', 403));
	});
	await assert.rejects(() => denied.get({ prop: 'info' }, retryOptions), isGlobalReadDenied);
	assert.equal(requests, 1);
});

test('standalone JSON reads keep the status of HTML errors and retry an empty HTTP 200', async (t) => {
	let requests = 0;
	t.mock.method(globalThis, 'fetch', () => {
		switch (++requests) {
			case 1: return Promise.resolve(html('<h1>Forbidden</h1>', 403));
			case 2: return Promise.resolve(html(''));
			default: return Promise.resolve(json({ results: [] }));
		}
	});

	await assert.rejects(
		() => fetchJson(endpoint, 3, 'test HTTP status', (data) => data),
		(error: unknown) => FexiosResponseError.is(error) && error.response.status === 403,
	);
	assert.equal(requests, 1);
	assert.deepEqual(await fetchJson(endpoint, 3, 'test empty JSON', (data) => data), { results: [] });
	assert.equal(requests, 3);
});

test('a write whose reply is lost is sent once', async () => {
	const appended: string[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		appended.push(String((await input.formData()).get('appendtext')));
		return html('<h1>Gateway error</h1>', 502);
	});
	await assert.rejects(() => api.postWithToken('csrf', { action: 'edit', appendtext: 'row' }, retryOptions));
	assert.deepEqual(appended, ['row']);
	await assert.rejects(() => api.post({ action: 'edit', appendtext: 'direct row' }, retryOptions));
	assert.deepEqual(appended, ['row', 'direct row']);
});

test('a rejected badtoken write still refreshes its token', async () => {
	let tokenRequests = 0;
	const tokens: unknown[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: `test-token-${++tokenRequests}` } } });
		}
		tokens.push((await input.formData()).get('token'));
		return tokens.length === 1
			? json({ errors: [{ code: 'badtoken', text: 'Invalid token' }] })
			: json({ edit: { result: 'Success' } });
	});
	await api.postWithToken('csrf', { action: 'edit', text: 'new content' }, retryOptions);
	assert.deepEqual(tokens, ['test-token-1', 'test-token-2']);
});

test('HTML forms parse normally and a failed form write is never replayed', async () => {
	let posts = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return html('<form id="mw-abusefilter-editing-form" action="/index.php"><textarea name="wpFilterRules">old</textarea></form>');
		}
		assert.equal((await input.formData()).get('wpFilterRules'), 'old');
		posts++;
		return posts === 1 ? html('<h1>Gateway error</h1>', 502) : html('<div class="successbox">Saved</div>');
	});
	const { action, formSnippet } = await getAbuseFilterDetails(api, 1);
	assert.equal(formSnippet.wpFilterRules, 'old');
	await assert.rejects(() => submitAbuseFilterForm(api, 1, action, formSnippet));
	assert.equal(posts, 1);
	await submitAbuseFilterForm(api, 1, action, formSnippet);
	assert.equal(posts, 2);
});

test('a form reply without confirmation succeeds only if the saved filter matches', async () => {
	let checks = 0;
	let posts = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		assert.equal(input.method, 'POST');
		if (new URL(input.url).pathname === '/index.php') {
			posts++;
			return html(posts === 1 ? '<title>AbuseFilter</title><p>List</p>' : '<title>Log in</title><form id="userloginForm"></form>');
		}
		const form = await input.formData();
		assert.equal(form.get('list'), 'abusefilters');
		assert.equal(form.get('abfstartid'), '7');
		assert.equal(form.get('abfendid'), '7');
		const pattern = ++checks === 1 ? 'a\nb\nc' : 'other rules';
		return json({ query: { abusefilters: [{ id: 7, pattern }] } });
	});
	const fields = { wpFilterRules: 'a\r\nb\rc' };
	await submitAbuseFilterForm(api, 7, '/index.php', fields);
	await assert.rejects(() => submitAbuseFilterForm(api, 7, '/index.php', fields), /saved rules could not be verified/);
	assert.equal(posts, 2);
	assert.equal(checks, 2);
});

test('broken-file queries have a single retry budget', async () => {
	let requests = 0;
	const api = client(() => {
		requests++;
		return Promise.resolve(html('<h1>Gateway error</h1>', 502));
	});
	await assert.rejects(() => safePost(api, { prop: 'info' }, { retries: 2 }));
	assert.equal(requests, 3);
});

test('pagination forwards every continuation field and rejects a repeated token', async () => {
	let calls = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		const form = await input.formData();
		if (++calls > 1) {
			assert.equal(form.get('continue'), '-||');
			assert.equal(form.get('clcontinue'), '12|Category');
		}
		return json({ 'continue': { 'continue': '-||', clcontinue: '12|Category' }, query: { pages: [] } });
	});
	const pages = paginate(api, { prop: 'categories' }, retryOptions);
	assert.equal((await pages.next()).done, false);
	await assert.rejects(() => pages.next(), /Repeated continuation/);
	assert.equal(calls, 2);
});
