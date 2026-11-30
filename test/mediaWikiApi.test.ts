import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BotMediaWikiApi } from '../src/utils/core/mediaWikiApi.ts';
import paginate from '../src/utils/core/paginate.ts';
import { safePost } from '../src/utils/report/brokenFileClient.ts';
import { getAbuseFilterDetails, submitAbuseFilterForm } from '../src/utils/wiki/abuseFilter.ts';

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

test('read-only queries retry gateway, HTTP 200 non-JSON, and maxlag errors but stop on HTTP 403', async () => {
	let requests = 0;
	const api = client(() => {
		switch (++requests) {
			case 1: return Promise.resolve(html('<h1>Gateway error</h1>', 502));
			case 2: return Promise.resolve(html('<html>Maintenance</html>', 200));
			case 3: return Promise.resolve(json({ errors: [{ code: 'maxlag', text: 'Database lag' }] }));
			default: return Promise.resolve(json({ query: { pages: [] } }));
		}
	});
	const response = await api.post<{ query: { pages: unknown[] } }>({ prop: 'info' }, { ...retryOptions, retry: 4 });
	assert.deepEqual(response.data.query.pages, []);
	assert.equal(requests, 4);

	requests = 0;
	const denied = client(() => {
		requests++;
		return Promise.resolve(html('<h1>Forbidden</h1>', 403));
	});
	await assert.rejects(() => denied.get({ prop: 'info' }, retryOptions));
	assert.equal(requests, 1);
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
	await assert.rejects(() => submitAbuseFilterForm(api, action, formSnippet));
	assert.equal(posts, 1);
	await submitAbuseFilterForm(api, action, formSnippet);
	assert.equal(posts, 2);
});

test('submitAbuseFilterForm accepts clean no-change redirect without successbox', async () => {
	const api = client(() => Promise.resolve(html('<html><head><title>AbuseFilter</title></head><body><p>List</p></body></html>', 200)));
	await submitAbuseFilterForm(api, '/index.php', { wpFilterRules: '1 == 1' });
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
