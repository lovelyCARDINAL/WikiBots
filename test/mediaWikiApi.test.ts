import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { FexiosResponseError } from 'fexios';
import { createApi, getMinRequestIntervalMs } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { BotMediaWikiApi, MAX_RETRY_AFTER_MS, RateLimitBudgetExceededError, createRequestPacer, isGlobalReadDenied } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { getAbuseFilterDetails, submitAbuseFilterForm, syncAbuseFilterRules } from '#moegirl/abuse-filter/abuseFilter.ts';
import { safePost } from '#moegirl/report/broken-file-links/client.ts';
import { hidePages } from '#moegirl/suppress/suppressHelper.ts';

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

function mockRequestClock(t: TestContext): (ms: number) => void {
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	t.mock.timers.enable({ apis: ['setTimeout'] });
	return (ms) => {
		now += ms;
		t.mock.timers.tick(ms);
	};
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

test('ordinary queries and each page use at most ten attempts', async () => {
	let requests = 0;
	const api = client(() => {
		requests++;
		return Promise.resolve(html('<h1>Gateway error</h1>', 503));
	});
	await assert.rejects(() => api.get({ prop: 'info' }, { onRetry: () => {} }));
	assert.equal(requests, 10);
	requests = 0;
	const pages = paginate(api, { list: 'allpages' });
	await assert.rejects(() => pages.next());
	assert.equal(requests, 10);
});

test('query response validation uses the same read budget and does not retry permission errors', async () => {
	let requests = 0;
	const api = client(() => {
		requests++;
		return Promise.resolve(requests === 1 ? json({}) : requests === 2 ? html('temporary', 503) : json({ query: {} }));
	});
	assert.deepEqual((await safePost(api, { prop: 'info' })).data, { query: {} });
	assert.equal(requests, 3);

	requests = 0;
	const denied = client(() => {
		requests++;
		return Promise.resolve(json({ errors: [{ code: 'permissiondenied', text: 'Forbidden' }] }));
	});
	await assert.rejects(() => safePost(denied, { prop: 'info' }));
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

test('token and direct writes retry only explicit pre-execution API errors', async () => {
	let writes = 0;
	const api = client((input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
		}
		writes++;
		return Promise.resolve(writes === 1
			? json({ errors: [{ code: 'maxlag', text: 'Busy' }] })
			: writes === 2
				? json({ errors: [{ code: 'ratelimited', text: 'Rate limited' }] }, 429)
				: json({ edit: { result: 'Success' } }));
	});
	await api.postWithToken('csrf', { action: 'edit', appendtext: 'row' });
	assert.equal(writes, 3);
	writes = 0;
	await api.post({ action: 'edit', appendtext: 'row' });
	assert.equal(writes, 3);
});

test('a legacy write retry count cannot exceed twenty attempts', async () => {
	let writes = 0;
	const api = client((input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
		}
		writes++;
		return Promise.resolve(json({ errors: [{ code: 'maxlag', text: 'Busy' }] }));
	});
	await assert.rejects(() => api.postWithToken('csrf', { action: 'edit', appendtext: 'row' }, { retry: 50 }));
	assert.equal(writes, 20);
});

test('ambiguous write outcomes and permanent errors are not replayed', async () => {
	const failures = [
		() => { throw new TypeError('fetch failed'); },
		() => json({ errors: [{ code: 'badtoken', text: 'Gateway error with untrusted body' }] }, 503),
		() => json({ errors: [{ code: 'maxlag', text: 'Busy' }] }, 503),
		() => json({ errors: [{ code: 'badtoken', text: 'Invalid token' }, { code: 'permissiondenied', text: 'Forbidden' }] }),
		() => json({ errors: [{ code: 'editconflict', text: 'Conflict' }] }),
		() => html('Rate limited without an Action API rejection', 429),
	];
	for (const failure of failures) {
		let writes = 0;
		const api = client((input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
			}
			writes++;
			return Promise.resolve().then(failure);
		});
		await assert.rejects(() => api.postWithToken('csrf', { action: 'edit', appendtext: 'row' }));
		assert.equal(writes, 1);
	}
});

test('a dropped reply can be retried for replacement, null edit, purge, and page deletion', async () => {
	for (const params of [
		{ action: 'edit', title: 'Page', text: 'fixed replacement', baserevid: 123 },
		{ action: 'edit', title: 'Page', text: 'unguarded replacement' },
		{ action: 'edit', title: 'Page', text: 'replacement', baserevid: 123, basetimestamp: '2026-12-03T06:00:00Z' },
		{ action: 'delete', title: 'Page' },
		{ action: 'delete', pageid: 123 },
		{ action: 'edit', title: 'Page', appendtext: '' },
		{ action: 'purge', titles: 'Page' },
	]) {
		let writes = 0;
		const api = client((input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
			}
			return Promise.resolve(++writes === 1 ? html('Gateway error', 503) : json({ edit: { result: 'Success' } }));
		});
		await api.postWithToken('csrf', params);
		assert.equal(writes, 2);
	}
});

test('writes without safe replay semantics do not repeat after a dropped reply', async () => {
	for (const params of [
		new URLSearchParams({ action: 'edit', section: 'new', text: 'new message', baserevid: '123' }),
		{ action: 'edit', prependtext: 'new warning', baserevid: 123 },
		{ action: 'protect', title: 'Page', protections: 'edit=sysop' },
	]) {
		let posts = 0;
		const api = client(() => {
			posts++;
			return Promise.resolve(html('Gateway error', 503));
		});
		await assert.rejects(() => api.post(params));
		assert.equal(posts, 1);
	}
});

test('page deletion retries transport errors but stops when the API denies permission', async () => {
	let deletions = 0;
	const api = client(() => Promise.resolve(++deletions === 1
		? html('Gateway error', 503)
		: json({ errors: [{ code: 'permissiondenied', text: 'Forbidden' }] }, 403)));
	await assert.rejects(() => api.post({ action: 'delete', title: 'Page' }));
	assert.equal(deletions, 2);
});

test('the HTML page deletion fallback retries a transient gateway error', async () => {
	let deletes = 0;
	const api = client((input) => {
		assert.ok(input instanceof Request);
		if (new URL(input.url).pathname === '/api.php') {
			return Promise.resolve(json({ query: { allpages: [{ title: 'User:Test' }] } }));
		}
		if (input.method === 'GET') {
			return Promise.resolve(html('<input name="wpEditToken" value="mock-token"><input name="wpConfirmationRevId" value="123">'));
		}
		return Promise.resolve(++deletes === 1 ? html('Gateway error', 503) : html('<title>操作完成</title>'));
	});
	await hidePages(api, 'Test');
	assert.equal(deletes, 2);
});

test('the HTML page deletion fallback succeeds if a 503 replay finds the page already deleted', async () => {
	let deletes = 0;
	let missingChecks = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (new URL(input.url).pathname === '/api.php') {
			const form = await input.formData();
			if (form.get('titles') === 'User:Test') {
				missingChecks++;
				return json({ query: { pages: [{ title: 'User:Test', missing: true }] } });
			}
			return json({ query: { allpages: [{ title: 'User:Test' }] } });
		}
		if (input.method === 'GET') {
			return html('<input name="wpEditToken" value="mock-token"><input name="wpConfirmationRevId" value="123">');
		}
		return ++deletes === 1
			? html('Gateway error', 503)
			: html('<title>错误</title><div class="errorbox">页面不存在</div>');
	});
	await hidePages(api, 'Test');
	assert.equal(deletes, 2);
	assert.equal(missingChecks, 1);
});

test('a timed-out new section is not submitted twice', async () => {
	let submissions = 0;
	const api = client((input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
		}
		submissions++;
		return new Promise<Response>((_resolve, reject) => {
			if (input.signal.aborted) {
				reject(input.signal.reason);
				return;
			}
			input.signal.addEventListener('abort', () => reject(input.signal.reason), { once: true });
		});
	});
	await assert.rejects(
		() => api.postWithToken('csrf', { action: 'edit', title: 'Talk:Page', section: 'new', text: 'message' }, { fexiosOptions: { timeout: 5 } }),
		/timed out/i,
	);
	assert.equal(submissions, 1);
});

test('SDK automatic relogin replays consume the same write budget', async () => {
	let logins = 0;
	let writes = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			const type = new URL(input.url).searchParams.get('type');
			return json({ query: { tokens: { [`${type}token`]: 'token' } } });
		}
		const form = await input.formData();
		if (form.get('action') === 'login') {
			logins++;
			return json({ login: { result: 'Success', lgusername: 'test-bot' } });
		}
		writes++;
		return json({ errors: [{ code: 'assertuserfailed', text: 'Session expired' }] });
	});
	await api.login('test-bot@bot', 'test-password');
	await assert.rejects(
		() => api.postWithToken('csrf', { action: 'edit', appendtext: 'row' }, { retry: 2 }),
		/limit of 2 attempts/,
	);
	assert.equal(writes, 2);
	assert.ok(logins > 1);
});

test('token fetch auto-relogins and succeeds after assertuserfailed', async () => {
	let tokenGets = 0;
	let logins = 0;
	let writes = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			const params = new URL(input.url).searchParams;
			if (params.get('meta') === 'tokens') {
				const type = params.get('type');
				if (type === 'csrf' && ++tokenGets === 1) {
					return json({ errors: [{ code: 'assertuserfailed', text: 'Session expired' }] });
				}
				return json({ query: { tokens: { [`${type}token`]: 'fresh-token' } } });
			}
			return json({ query: {} });
		}
		const form = await input.formData();
		if (form.get('action') === 'login') {
			logins++;
			return json({ login: { result: 'Success', lgusername: 'test-bot' } });
		}
		writes++;
		assert.equal(form.get('token'), 'fresh-token');
		return json({ edit: { result: 'Success' } });
	});
	await api.login('test-bot@bot', 'test-password');
	await api.postWithToken('csrf', { action: 'edit', title: 'Page', text: 'body' });
	assert.equal(tokenGets, 2);
	assert.equal(logins, 2);
	assert.equal(writes, 1);
});

test('mixed assertion error payloads do not trigger auto-relogin replays', async () => {
	let logins = 0;
	let writes = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			const type = new URL(input.url).searchParams.get('type');
			return json({ query: { tokens: { [`${type}token`]: 'token' } } });
		}
		const form = await input.formData();
		if (form.get('action') === 'login') {
			logins++;
			return json({ login: { result: 'Success', lgusername: 'test-bot' } });
		}
		writes++;
		return json({
			errors: [
				{ code: 'assertuserfailed', text: 'Session expired' },
				{ code: 'permissiondenied', text: 'Forbidden' },
			],
		});
	});
	await api.login('test-bot@bot', 'test-password');
	await assert.rejects(() => api.postWithToken('csrf', { action: 'edit', title: 'Page', text: 'body' }));
	assert.equal(logins, 1);
	assert.equal(writes, 1);
});

test('canReplayWrite guards watch expiry, URL query conflicts, numbered sections, and duplicate keys', async () => {
	for (const { params, options, expected } of [
		{ params: { action: 'watch', titles: 'Page' }, expected: 2 },
		{ params: { action: 'watch', titles: 'Page', expiry: '1 week' }, expected: 1 },
		{ params: { action: 'edit', title: 'Page', section: '0', text: 'lead' }, expected: 2 },
		{ params: { action: 'edit', title: 'Page', section: '1', text: 'sec', baserevid: 123 }, expected: 2 },
		{ params: { action: 'edit', title: 'Page', section: '1', text: 'sec' }, expected: 1 },
		{ params: new URLSearchParams([ ['action', 'edit'], ['section', '0'], ['section', '1'], ['text', 'a'] ]), expected: 1 },
		{ params: new URLSearchParams([ ['action', 'edit'], ['text', 'a'], ['text', 'b'] ]), expected: 1 },
		{ params: { action: 'edit', title: 'Page', text: 'body' }, options: { fexiosOptions: { query: { action: 'edit' } } }, expected: 1 },
	]) {
		let writes = 0;
		const api = client((input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
			}
			return Promise.resolve(++writes === 1 ? html('Gateway error', 503) : json({ edit: { result: 'Success' } }));
		});
		if (expected === 2) {
			await api.postWithToken('csrf', params, options);
		} else {
			await assert.rejects(() => api.postWithToken('csrf', params, options));
		}
		assert.equal(writes, expected);
	}
});

test('Retry-After exceeding 300 seconds stops retries immediately for reads and writes', async () => {
	let reads = 0;
	let writes = 0;
	const api = client((input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			reads++;
			return Promise.resolve(Response.json({ errors: [{ code: 'ratelimited', text: 'Slow down' }] }, {
				status: 429,
				headers: { 'retry-after': '301' },
			}));
		}
		writes++;
		return Promise.resolve(Response.json({ errors: [{ code: 'ratelimited', text: 'Slow down' }] }, {
			status: 429,
			headers: { 'retry-after': '301' },
		}));
	});
	await assert.rejects(() => api.get({ action: 'query', prop: 'info', titles: 'Page' }));
	await assert.rejects(() => api.post({ action: 'edit', title: 'Page', text: 'body' }));
	assert.equal(reads, 1);
	assert.equal(writes, 1);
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

test('AbuseFilter synchronization finishes the batch and reports each failed filter', async (t) => {
	const errors: string[] = [];
	t.mock.method(console, 'error', (message: string) => errors.push(message));
	const submissions: number[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		const url = new URL(input.url);
		if (input.method === 'GET') {
			const id = Number(url.searchParams.get('title')?.split('/')[1]);
			if (id === 2) {
				return html('<h1>Forbidden</h1>', 403);
			}
			return html(`<form id="mw-abusefilter-editing-form" action="/index.php?id=${id}"><textarea name="wpFilterRules">${id === 1 ? 'changed' : 'old'}</textarea></form>`);
		}
		const id = Number(url.searchParams.get('id'));
		submissions.push(id);
		assert.equal((await input.formData()).get('wpFilterRules'), `desired ${id}`);
		return id === 3
			? html('<div class="errorbox">sensitive rule details</div>')
			: html('<div class="successbox">Saved</div>');
	});
	const updates = Array.from({ length: 7 }, (_, index) => ({ id: index + 1, current: 'old', desired: `desired ${index + 1}` }));
	const failures = await syncAbuseFilterRules(api, 'en', updates);
	assert.equal(failures, 3);
	assert.deepEqual(submissions.toSorted((a, b) => a - b), [3, 4, 5, 6, 7]);
	assert.deepEqual(errors.toSorted(), [
		'Could not read the edit form for en abuse filter 2',
		'Could not save and verify the rules for en abuse filter 3',
		'en abuse filter 1 changed during synchronization',
	]);
});

test('broken-file queries have a single retry budget', async () => {
	let requests = 0;
	const api = client(() => {
		requests++;
		return Promise.resolve(html('<h1>Gateway error</h1>', 502));
	});
	await assert.rejects(() => safePost(api, { prop: 'info' }));
	assert.equal(requests, 10);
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

test('request pacing covers concurrent reads, token fetches and writes', async () => {
	assert.equal(getMinRequestIntervalMs('qiuwen'), 2_000);
	assert.equal(getMinRequestIntervalMs('zh'), 50);
	assert.equal(getMinRequestIntervalMs('cm'), 50);
	assert.equal(getMinRequestIntervalMs('bwiki:valorant'), 50);
	assert.equal(getMinRequestIntervalMs('meta'), 50);

	const starts: number[] = [];
	const api = new BotMediaWikiApi({
		baseURL: endpoint,
		minRequestIntervalMs: 50,
		fexiosConfigs: {
			fetch: (input) => {
				starts.push(performance.now());
				assert.ok(input instanceof Request);
				return Promise.resolve(input.method === 'GET'
					? json({ query: { tokens: { csrftoken: 't' } } })
					: json({ edit: { result: 'Success' } }));
			},
		},
	});
	await Promise.all([
		api.post({ action: 'query', prop: 'info' }),
		api.postWithToken('csrf', { action: 'edit', title: 'A', text: '1' }),
	]);
	assert.equal(starts.length, 3);
	assert.ok(starts[2] - starts[0] >= 80, `Expected >= 80ms span across 3 paced calls, got ${starts[2] - starts[0]}`);
	assert.ok(starts[2] - starts[1] >= 40, `Expected >= 40ms gap for final call, got ${starts[2] - starts[1]}`);
});

test('requests do not catch up in a burst after a delayed pacing timer', async (t) => {
	const advance = mockRequestClock(t);
	const pacer = createRequestPacer(200);
	const releases: number[] = [];
	const pending = Array.from({ length: 3 }, () => pacer.waitForSlot().then(() => releases.push(performance.now())));

	await setImmediate();
	assert.deepEqual(releases, [0]);
	advance(500);
	await setImmediate();
	assert.deepEqual(releases, [0, 500]);
	advance(199);
	await setImmediate();
	assert.deepEqual(releases, [0, 500]);
	advance(1);
	await Promise.all(pending);
	assert.deepEqual(releases, [0, 500, 700]);
});

test('a 429 defers already queued clients on the same site and Commons keeps its own interval', async (t) => {
	const advance = mockRequestClock(t);
	const zh = createApi('zh');
	const anotherZh = createApi('zh');
	const commons = createApi('cm');
	const { promise: limitedResponse, resolve: replyToZh } = Promise.withResolvers<Response>();
	const starts: Array<[string, number]> = [];
	for (const [label, api] of [ ['zh', zh], ['another zh', anotherZh], ['cm', commons] ] as const) {
		api.config.fexiosConfigs.fetch = () => {
			starts.push([label, performance.now()]);
			return label === 'zh' ? limitedResponse : Promise.resolve(json({ query: {} }));
		};
	}

	const limited = assert.rejects(() => zh.get({ action: 'query' }, { retry: 1 }),
		(error: unknown) => FexiosResponseError.is(error) && error.response.status === 429);
	await setImmediate();
	const pendingZh = anotherZh.get({ action: 'query' });
	await commons.get({ action: 'query' });
	const pendingCommons = commons.get({ action: 'query' }, { noCache: true });
	await setImmediate();
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0] ]);

	advance(25);
	replyToZh(Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }));
	await limited;
	advance(24);
	await setImmediate();
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0] ]);
	advance(1);
	await pendingCommons;
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0], ['cm', 50] ]);

	advance(1_974);
	await setImmediate();
	assert.equal(starts.length, 3);
	advance(1);
	await pendingZh;
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0], ['cm', 50], ['another zh', 2_025] ]);
});

test('createApi spaces Qiuwen requests two seconds apart', async (t) => {
	const advance = mockRequestClock(t);
	const qiuwen = createApi('qiuwen');
	const starts: number[] = [];
	qiuwen.config.fexiosConfigs.fetch = () => {
		starts.push(performance.now());
		return Promise.resolve(json({ query: {} }));
	};

	await qiuwen.get({ action: 'query' });
	const pending = qiuwen.get({ action: 'query' }, { noCache: true });
	await setImmediate();
	advance(1_999);
	await setImmediate();
	assert.deepEqual(starts, [0]);
	advance(1);
	await pending;
	assert.deepEqual(starts, [0, 2_000]);
});

test('a 429 Retry-After within the 5-minute wait budget waits the full server delay', async (t) => {
	const advance = mockRequestClock(t);
	const starts: number[] = [];
	const api = new BotMediaWikiApi({
		baseURL: endpoint,
		minRequestIntervalMs: 500,
		fexiosConfigs: {
			fetch: () => {
				starts.push(performance.now());
				return Promise.resolve(starts.length === 1
					? Response.json({}, { status: 429, headers: { 'Retry-After': '180' } })
					: json({ query: {} }));
			},
		},
	});

	await assert.rejects(() => api.get({ action: 'query' }, { retry: 1 }),
		(error: unknown) => FexiosResponseError.is(error) && error.response.status === 429);
	const next = api.get({ action: 'query' }, { noCache: true });
	await setImmediate();
	advance(179_999);
	await setImmediate();
	assert.deepEqual(starts, [0]);
	advance(1);
	await next;
	assert.deepEqual(starts, [0, 180_000]);
});

test('an over-budget 429 cancels its response body and stops the site queue', async (t) => {
	const advance = mockRequestClock(t);
	const pacer = createRequestPacer(500);
	const clientA = new BotMediaWikiApi({ baseURL: endpoint, requestPacer: pacer });
	const clientB = new BotMediaWikiApi({ baseURL: endpoint, requestPacer: pacer });
	const otherSite = new BotMediaWikiApi({ baseURL: endpoint, minRequestIntervalMs: 500 });
	const { promise: limitedResponse, resolve: replyToA } = Promise.withResolvers<Response>();
	const { promise: bodyCancellation, reject: rejectCancellation } = Promise.withResolvers<void>();
	const cancelBody = t.mock.fn(() => bodyCancellation);
	let callsA = 0;
	let callsB = 0;
	let callsOther = 0;
	clientA.config.fexiosConfigs.fetch = () => {
		callsA++;
		return limitedResponse;
	};
	clientB.config.fexiosConfigs.fetch = () => {
		callsB++;
		return Promise.resolve(json({ query: {} }));
	};
	otherSite.config.fexiosConfigs.fetch = () => {
		callsOther++;
		return Promise.resolve(json({ query: {} }));
	};

	const active = assert.rejects(() => clientA.get({ action: 'query' }, { retry: 15 }),
		(error: unknown) => error instanceof RateLimitBudgetExceededError && error.maxRetryAfterMs === MAX_RETRY_AFTER_MS);
	await setImmediate();
	const queued = assert.rejects(() => clientB.get({ action: 'query' }),
		(error: unknown) => error instanceof RateLimitBudgetExceededError);
	await setImmediate();

	advance(100);
	replyToA(new Response(new ReadableStream({ cancel: cancelBody }), { status: 429, headers: { 'Retry-After': '86400' } }));
	await Promise.all([active, queued]);
	assert.equal(cancelBody.mock.callCount(), 1);
	rejectCancellation(new Error('Response body cancellation failed'));
	await setImmediate();
	await assert.rejects(() => clientB.get({ action: 'query' }, { noCache: true }),
		(error: unknown) => error instanceof RateLimitBudgetExceededError);
	await otherSite.get({ action: 'query' });

	assert.equal(callsA, 1);
	assert.equal(callsB, 0);
	assert.equal(callsOther, 1);
});
