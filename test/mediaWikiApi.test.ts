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

test('request pacing covers concurrent reads, token fetches and writes', async () => {
	assert.equal(getMinRequestIntervalMs('qiuwen'), 2_000);
	assert.equal(getMinRequestIntervalMs('zh'), 500);
	assert.equal(getMinRequestIntervalMs('cm'), 500);
	assert.equal(getMinRequestIntervalMs('bwiki:valorant'), 500);
	assert.equal(getMinRequestIntervalMs('meta'), 500);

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

	advance(100);
	replyToZh(Response.json({}, { status: 429, headers: { 'Retry-After': '2' } }));
	await limited;
	advance(399);
	await setImmediate();
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0] ]);
	advance(1);
	await pendingCommons;
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0], ['cm', 500] ]);

	advance(1_599);
	await setImmediate();
	assert.equal(starts.length, 3);
	advance(1);
	await pendingZh;
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0], ['cm', 500], ['another zh', 2_100] ]);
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
