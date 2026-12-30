import assert from 'node:assert/strict';
import process from 'node:process';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { FexiosResponseError } from 'fexios';
import { createApi, getMinRequestIntervalMs, loginWithBotPassword } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { BotMediaWikiApi, MAX_RETRY_AFTER_MS, RateLimitBudgetExceededError, createRequestPacer, isGlobalReadDenied, isRetryableSearchError, SEARCH_VALIDATION_KEY } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import logger from '#lib/runtime/logger.ts';
import { getAbuseFilterDetails, parseAbuseFilterForm, submitAbuseFilterForm, syncAbuseFilterRules } from '#moegirl/lib/abuse-filter.ts';
import { safePost } from '#moegirl/lib/broken-file-links-client.ts';
import { hidePages } from '#moegirl/lib/suppress-helper.ts';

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

test('bot login retries an HTML 503 and logs only safe response metadata', async (t) => {
	const warn = t.mock.method(logger, 'warn', () => {});
	let posts = 0;
	const api = client(async (request) => {
		assert.ok(request instanceof Request);
		if (request.method === 'GET') {
			return json({ query: { tokens: { logintoken: 'test-token' } } });
		}
		const form = await request.formData();
		assert.equal(form.get('action'), 'login');
		assert.equal(form.get('lgtoken'), 'test-token');
		posts++;
		return posts === 1
			? html('<h1>Service Unavailable</h1> response-body-marker', 503)
			: json({ login: { result: 'Success', lguserid: 1, lgusername: 'test-bot' } });
	});

	await loginWithBotPassword(api, 'test-bot@bot', 'test-password', 2, 'zh');
	assert.equal(posts, 2);
	assert.equal(warn.mock.callCount(), 1);
	const log = warn.mock.calls[0]?.arguments.join(' ') ?? '';
	assert.match(log, /HTTP 503; text\/html/);
	assert.doesNotMatch(log, /response-body-marker|test-password|test-token/);
});

test('bot login retries only twice on persistent 504 and does not retry credential rejection', async (t) => {
	const error = t.mock.method(logger, 'error', () => {});
	const warn = t.mock.method(logger, 'warn', () => {});
	for (const gatewayTimeout of [true, false]) {
		let posts = 0;
		const api = client((request) => {
			assert.ok(request instanceof Request);
			if (request.method === 'GET') {
				return Promise.resolve(json({ query: { tokens: { logintoken: 'test-token' } } }));
			}
			posts++;
			return Promise.resolve(gatewayTimeout
				? html('<h1>Gateway Timeout</h1> response-body-marker', 504)
				: json({ login: { result: 'Failed', reason: { text: 'credential-rejection-marker' } } }));
		});
		await assert.rejects(() => loginWithBotPassword(api, 'test-bot@bot', 'test-password', 20, 'zh'));
		assert.equal(posts, gatewayTimeout ? 3 : 1);
	}
	assert.equal(error.mock.callCount(), 2);
	assert.equal(warn.mock.callCount(), 2);
	const log = error.mock.calls.map(({ arguments: args }) => args.join(' ')).join(' ');
	assert.match(log, /HTTP 504; text\/html/);
	assert.doesNotMatch(log, /response-body-marker|credential-rejection-marker|test-password|test-token/);
});

test('full revision content uses the main slot without extra GET or POST requests', async () => {
	const seen: Array<string | null> = [];
	const api = new BotMediaWikiApi({
		baseURL: endpoint,
		fexiosConfigs: {
			fetch: async (request) => {
				assert(request instanceof Request);
				const params = request.method === 'GET' ? new URL(request.url).searchParams : await request.formData();
				const slots = params.get('rvslots');
				assert(slots === null || typeof slots === 'string');
				seen.push(slots);
				const revisions = [
					{ revid: 12, slots: { main: { content: '' }, extra: { content: 'not the main text' } } },
					{ revid: 11, slots: { main: { content: 'text' } } },
					{ revid: 10, slots: { main: { texthidden: true }, extra: { content: 'not the main text' } } },
				];
				const pages = request.method === 'GET' ? [{ revisions }] : { 2: { revisions } };
				return json({ query: { pages }, warnings: [{ code: 'unrelated' }] });
			},
		},
	});
	const params = { prop: 'info|revisions', rvprop: 'ids|content', titles: 'Example' };
	for (const method of ['get', 'post'] as const) {
		const { data } = await api[method]<{
			query: { pages: Record<string, { revisions: Array<{ revid: number; content?: string }> }> };
			warnings: unknown[];
		}>(params, retryOptions);
		const { revisions } = Object.values(data.query.pages)[0]!;
		assert.deepEqual(revisions.map(({ revid, content }) => [revid, content]), [
			[12, ''], [11, 'text'], [10, undefined],
		]);
		assert.deepEqual(data.warnings, [{ code: 'unrelated' }]);
	}
	assert.deepEqual(seen, ['main', 'main']);
	assert(!Object.hasOwn(params, 'rvslots'));
});

test('BWIKI, the other Moegirl sites and Meta all request the main slot by default', async (t) => {
	for (const site of ['bwiki:valorant', 'lb', 'en', 'ja', 'meta'] as const) {
		const api = createApi(site);
		const fetch = t.mock.fn((request: Request | string | URL) => {
			assert(request instanceof Request);
			assert.equal(new URL(request.url).searchParams.get('rvslots'), 'main', site);
			return Promise.resolve(json({ query: { pages: [{ revisions: [{ slots: { main: { content: 'text' } } }] }] } }));
		});
		api.config.fexiosConfigs.fetch = fetch;
		const { data } = await api.get<{ query: { pages: Array<{ revisions: Array<{ content: string }> }> } }>({
			titles: 'Example', prop: 'revisions', rvprop: 'content',
		}, retryOptions);
		assert.equal(data.query.pages[0]?.revisions[0]?.content, 'text', site);
		assert.equal(fetch.mock.callCount(), 1, site);
	}
});

test('only the effective format version 2 opts into the main revision slot', async () => {
	const seen: Array<[string, string | null, string | null]> = [];
	const api = new BotMediaWikiApi({
		baseURL: endpoint,
		defaultParams: { formatversion: '1' },
		fexiosConfigs: {
			fetch: async (request) => {
				assert(request instanceof Request);
				const query = new URL(request.url).searchParams;
				const body = request.method === 'POST' ? await request.formData() : undefined;
				const version = body?.get('formatversion') ?? query.get('formatversion');
				const slots = body?.get('rvslots') ?? query.get('rvslots');
				assert(version === null || typeof version === 'string');
				assert(slots === null || typeof slots === 'string');
				seen.push([request.method, version, slots]);
				return json({ query: { pages: version === '2'
					? [{ revisions: [{ slots: { main: { content: 'modern' } } }] }]
					: { 2: { revisions: [{ '*': 'legacy' }] } },
				} });
			},
		},
	});
	const params = { prop: 'revisions', rvprop: 'content', titles: 'Example' };
	type RevisionResult = { query: { pages: Record<string, { revisions: object[] }> } };
	for (const method of ['get', 'post'] as const) {
		const legacy = await api[method]<RevisionResult>(params, retryOptions);
		assert.deepEqual(Object.values(legacy.data.query.pages)[0]?.revisions, [{ '*': 'legacy' }]);

		const modern = await api[method]<RevisionResult>({ ...params, formatversion: 2 }, retryOptions);
		assert.deepEqual(Object.values(modern.data.query.pages)[0]?.revisions, [
			{ slots: { main: { content: 'modern' } }, content: 'modern' },
		]);
	}
	assert.deepEqual(seen, [
		['GET', '1', null], ['GET', '2', 'main'], ['POST', '1', null], ['POST', '2', 'main'],
	]);
});

test('legacy sections, metadata, explicit slots and format version 1 are unchanged', async () => {
	const seen: Array<string | null> = [];
	const fetch: typeof globalThis.fetch = (request) => {
		assert(request instanceof Request);
		seen.push(new URL(request.url).searchParams.get('rvslots'));
		return Promise.resolve(json({ query: { pages: [{ revisions: [{ slots: { main: { content: 'nested' } } }] }] } }));
	};
	const api = new BotMediaWikiApi({ baseURL: endpoint, fexiosConfigs: { fetch } });
	const params = { prop: 'revisions', rvprop: 'content' };
	for (const extra of [
		{ rvsection: '0' }, { rvprop: 'ids|timestamp' }, { rvslots: '*' }, { rvparse: true }, { formatversion: 1 },
	]) {
		const { data } = await api.get<{ query: { pages: Array<{ revisions: object[] }> } }>({ ...params, ...extra }, retryOptions);
		assert(!Object.hasOwn(data.query.pages[0]!.revisions[0]!, 'content'));
	}
	assert.deepEqual(seen, [null, null, '*', null, null]);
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

test('direct, paginated and broken-file queries each use one ten-attempt budget', async () => {
	for (const [name, query] of [
		['direct', (api: BotMediaWikiApi) => api.get({ prop: 'info' })],
		['paginated', (api: BotMediaWikiApi) => paginate(api, { list: 'allpages' }).next()],
		['broken-file', (api: BotMediaWikiApi) => safePost(api, { prop: 'info' })],
	] as const) {
		let requests = 0;
		const api = client(() => {
			requests++;
			return Promise.resolve(html('<h1>Gateway error</h1>', 503));
		});
		await assert.rejects(() => query(api), name);
		assert.equal(requests, 10, name);
	}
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

test('sequential writes reuse the token through the shared write helper', async (t) => {
	t.mock.method(console, 'log', () => {});
	let tokenRequests = 0;
	const tokens: unknown[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: `test-token-${++tokenRequests}` } } });
		}
		tokens.push((await input.formData()).get('token'));
		return json({ edit: { result: 'Success' } });
	});

	await safePostWithToken(api, 'csrf', { action: 'edit', title: 'First', text: 'new content' });
	await safePostWithToken(api, 'csrf', { action: 'edit', title: 'Second', text: 'new content' }, retryOptions);
	assert.equal(tokenRequests, 1);
	assert.deepEqual(tokens, ['test-token-1', 'test-token-1']);
});

test('page protection on writes warns once without probing protection levels or retrying', async (t) => {
	const { exitCode } = process;
	t.after(() => {
		process.exitCode = exitCode;
	});
	process.exitCode = undefined;
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});
	const actions: string[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			assert.equal(new URL(input.url).searchParams.get('meta'), 'tokens');
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		const params = await input.formData();
		const action = String(params.get('action'));
		actions.push(action);
		const code = { 'delete': 'protectedpage', protect: 'cascadeprotected', edit: 'titleprotected' }[action] ?? 'permissiondenied';
		return json({ errors: [{ code, text: 'Access denied' }] });
	});

	for (const action of ['delete', 'protect', 'edit']) {
		assert.equal(await safePostWithToken(api, 'csrf', { action, title: 'Protected' }, retryOptions), undefined);
	}
	assert.deepEqual(actions, ['delete', 'protect', 'edit']);
	assert.equal(warn.mock.callCount(), 3);
	assert.equal(error.mock.callCount(), 0);
	assert.equal(process.exitCode, undefined);
	await safePostWithToken(api, 'csrf', { action: 'move', title: 'Denied' }, retryOptions);
	assert.equal(warn.mock.callCount(), 3);
	assert.equal(error.mock.callCount(), 1);
	assert.equal(process.exitCode, 1);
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

test('page deletion retries transport errors but stops when the API denies permission', async () => {
	let deletions = 0;
	const api = client(() => Promise.resolve(++deletions === 1
		? html('Gateway error', 503)
		: json({ errors: [{ code: 'permissiondenied', text: 'Forbidden' }] }, 403)));
	await assert.rejects(() => api.post({ action: 'delete', title: 'Page' }));
	assert.equal(deletions, 2);
});

test('HTML page deletion retries once after a gateway error and verifies an already missing page', async () => {
	for (const alreadyDeleted of [false, true]) {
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
			if (++deletes === 1) {
				return html('Gateway error', 503);
			}
			return alreadyDeleted
				? html('<title>错误</title><div class="errorbox">页面不存在</div>')
				: html('<title>操作完成</title>');
		});
		await hidePages(api, 'Test');
		assert.equal(deletes, 2);
		assert.equal(missingChecks, Number(alreadyDeleted));
	}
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

test('a write with a cached token recovers when the BotPassword session expires', async () => {
	let loginCount = 0;
	let sessionExpired = false;
	const tokenQueries: number[] = [];
	const editTokens: unknown[] = [];
	let successfulEdits = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			const type = new URL(input.url).searchParams.get('type');
			if (type === 'login') {
				return json({ query: { tokens: { logintoken: 'login-token' } } });
			}
			assert.equal(type, 'csrf');
			tokenQueries.push(loginCount);
			return sessionExpired
				? json({ errors: [{ code: 'assertuserfailed', text: 'Session expired' }] })
				: json({ query: { tokens: { csrftoken: `csrf-${loginCount}` } } });
		}

		const form = await input.formData();
		if (form.get('action') === 'login') {
			loginCount++;
			sessionExpired = false;
			return json({ login: { result: 'Success', lgusername: 'test-bot' } });
		}
		assert.equal(form.get('action'), 'edit');
		assert.equal(form.get('assertuser'), 'test-bot');
		const token = form.get('token');
		editTokens.push(token);
		if (sessionExpired) {
			return json({ errors: [{ code: 'assertuserfailed', text: 'Session expired' }] });
		}
		if (token !== `csrf-${loginCount}`) {
			return json({ errors: [{ code: 'badtoken', text: 'Invalid token' }] });
		}
		successfulEdits++;
		return json({ edit: { result: 'Success' } });
	});

	await api.login('test-bot@bot', 'test-password');
	await api.postWithToken('csrf', { action: 'edit', title: 'Page', appendtext: 'first row' });
	sessionExpired = true;
	const { data } = await api.postWithToken('csrf', { action: 'edit', title: 'Page', appendtext: 'second row' });
	assert.deepEqual(data, { edit: { result: 'Success' } });
	assert.equal(loginCount, 2);
	assert.deepEqual(tokenQueries, [1, 2]);
	// The SDK replays once after relogin; badtoken then triggers a fresh token.
	assert.deepEqual(editTokens, ['csrf-1', 'csrf-1', 'csrf-1', 'csrf-2']);
	assert.equal(successfulEdits, 2);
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

test('a dropped write reply is replayed only for eligible actions and parameters', async () => {
	for (const { name, params, options, direct, replay } of [
		{ name: 'replace with revision and timestamp guards', params: { action: 'edit', title: 'Page', text: 'body', baserevid: 123, basetimestamp: '2026-12-03T06:00:00Z' }, replay: true },
		{ name: 'replace without revision guard', params: { action: 'edit', title: 'Page', text: 'body' }, replay: true },
		{ name: 'delete by title', params: { action: 'delete', title: 'Page' }, replay: true },
		{ name: 'delete by ID', params: { action: 'delete', pageid: 123 }, replay: true },
		{ name: 'null edit', params: { action: 'edit', title: 'Page', appendtext: '' }, replay: true },
		{ name: 'purge', params: { action: 'purge', titles: 'Page' }, replay: true },
		{ name: 'token append', params: { action: 'edit', appendtext: 'row' } },
		{ name: 'direct append', params: { action: 'edit', appendtext: 'row' }, direct: true },
		{ name: 'prepend', params: { action: 'edit', prependtext: 'warning', baserevid: 123 }, direct: true },
		{ name: 'new section', params: new URLSearchParams({ action: 'edit', section: 'new', text: 'message', baserevid: '123' }), direct: true },
		{ name: 'protect', params: { action: 'protect', title: 'Page', protections: 'edit=sysop' }, direct: true },
		{ name: 'watch without expiry', params: { action: 'watch', titles: 'Page' }, replay: true },
		{ name: 'watch with expiry', params: { action: 'watch', titles: 'Page', expiry: '1 week' } },
		{ name: 'lead section', params: { action: 'edit', section: '0', text: 'lead' }, replay: true },
		{ name: 'numbered section with revision guard', params: { action: 'edit', section: '1', text: 'section', baserevid: 123 }, replay: true },
		{ name: 'numbered section without revision guard', params: { action: 'edit', section: '1', text: 'section' } },
		{ name: 'duplicate sections', params: new URLSearchParams([ ['action', 'edit'], ['section', '0'], ['section', '1'], ['text', 'a'] ]) },
		{ name: 'duplicate texts', params: new URLSearchParams([ ['action', 'edit'], ['text', 'a'], ['text', 'b'] ]) },
		{ name: 'action also in URL', params: { action: 'edit', text: 'body' }, options: { fexiosOptions: { query: { action: 'edit' } } } },
	]) {
		let posts = 0;
		const api = client((input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return Promise.resolve(json({ query: { tokens: { csrftoken: 'test-token' } } }));
			}
			return Promise.resolve(++posts === 1 ? html('Gateway error', 503) : json({ edit: { result: 'Success' } }));
		});
		const write = () => direct ? api.post(params) : api.postWithToken('csrf', params, options);
		if (replay) {
			await write();
		} else {
			await assert.rejects(write, name);
		}
		assert.equal(posts, replay ? 2 : 1, name);
	}
});

test('a write with Retry-After just above 300 seconds is not retried', async () => {
	let writes = 0;
	const api = client((input) => {
		assert.ok(input instanceof Request);
		assert.equal(input.method, 'POST');
		writes++;
		return Promise.resolve(Response.json({ errors: [{ code: 'ratelimited', text: 'Slow down' }] }, {
			status: 429,
			headers: { 'retry-after': '301' },
		}));
	});
	await assert.rejects(() => api.post({ action: 'edit', title: 'Page', text: 'body' }), { code: 'ratelimited' });
	assert.equal(writes, 1);
});

test('AbuseFilter editing forms retain successful fields and last-value duplicate behavior', () => {
	const form = parseAbuseFilterForm(`<div id="mw-content-text"><form action="/fallback">
		<input name="duplicate" value="first">
		<input name="duplicate" type="hidden" value="last">
		<input name="unchecked" type="checkbox">
		<input name="checked" type="checkbox" checked>
		<input name="radio" type="radio" checked value="chosen">
		<input name="submit" type="submit" value="discard">
		<input name="overwritten" value="input"><textarea name="overwritten">textarea</textarea>
		<select name="choice"><option value="first">first</option><option value="selected" selected>selected</option></select>
		<select name="default"><option value="first">first</option></select>
		<textarea name="wpFilterRules">a &amp; b</textarea>
	</form></div>`);
	assert.deepEqual(form, {
		action: '/fallback',
		formSnippet: { duplicate: 'last', checked: '1', radio: 'chosen', overwritten: 'textarea', choice: 'selected', 'default': 'first', wpFilterRules: 'a & b' },
	});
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
	assert.equal(getMinRequestIntervalMs('zh'), 50);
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

test('a 429 defers queued clients for the full 300 seconds while Commons keeps its own interval', async (t) => {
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
	const pendingCommons = commons.get({ action: 'query' });
	await setImmediate();
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0] ]);

	advance(25);
	replyToZh(Response.json({}, { status: 429, headers: { 'Retry-After': '300' } }));
	await limited;
	advance(24);
	await setImmediate();
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0] ]);
	advance(1);
	await pendingCommons;
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0], ['cm', 50] ]);

	advance(299_974);
	await setImmediate();
	assert.equal(starts.length, 3);
	advance(1);
	await pendingZh;
	assert.deepEqual(starts, [ ['zh', 0], ['cm', 0], ['cm', 50], ['another zh', 300_025] ]);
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
	const pending = qiuwen.get({ action: 'query' });
	await setImmediate();
	advance(1_999);
	await setImmediate();
	assert.deepEqual(starts, [0]);
	advance(1);
	await pending;
	assert.deepEqual(starts, [0, 2_000]);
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
	await assert.rejects(() => clientB.get({ action: 'query' }),
		(error: unknown) => error instanceof RateLimitBudgetExceededError);
	await otherSite.get({ action: 'query' });

	assert.equal(callsA, 1);
	assert.equal(callsB, 0);
	assert.equal(callsOther, 1);
});

test('CirrusSearch retries temporary errors and partial warnings on the same page', async () => {
	const offsets: Array<ReturnType<FormData['get']>> = [];
	const api = client(async (request) => {
		assert.ok(request instanceof Request);
		const body = await request.formData();
		offsets.push(body.get('sroffset'));
		switch (offsets.length) {
			case 1: return json({ errors: [{ code: 'cirrussearch-backend-error', key: 'cirrussearch-backend-error' }] });
			case 2: return json({ query: { search: [{ title: 'First' }] }, 'continue': { 'continue': '-||', sroffset: 1 } });
			case 3: return json({
				warnings: [{ code: 'cirrussearch-regex-timed-out' }, { code: 'another-search-warning' }],
				query: { search: [{ title: 'Partial' }] },
				'continue': { 'continue': '-||', sroffset: 9 },
			});
			default: return json({ query: { search: [{ title: 'Second' }] } });
		}
	});
	const titles: string[] = [];
	for await (const data of paginate<{ query: { search: Array<{ title: string }> } }>(api, { list: 'search' }, {
		...retryOptions,
		shouldRetry: isRetryableSearchError,
		customEnv: { [SEARCH_VALIDATION_KEY]: true },
	})) {
		titles.push(...data.query.search.map(({ title }) => title));
	}
	assert.deepEqual(offsets, [null, null, '1', '1']);
	assert.deepEqual(titles, ['First', 'Second']);
});

test('CirrusSearch does not retry invalid query syntax, denied access, or mixed API errors', async () => {
	for (const codes of [ ['cirrussearch-parse-error'], ['permissiondenied'], ['cirrussearch-backend-error', 'permissiondenied'] ]) {
		let requests = 0;
		const api = client(() => {
			requests++;
			return Promise.resolve(json({ errors: codes.map((code) => ({ code })) }));
		});
		await assert.rejects(api.post({ list: 'search' }, {
			...retryOptions,
			shouldRetry: isRetryableSearchError,
			customEnv: { [SEARCH_VALIDATION_KEY]: true },
		}));
		assert.equal(requests, 1);
	}
});

test('abuse filter form failures never include rule text from server HTML', async () => {
	const api = {
		config: { baseURL: 'https://wiki.example.test/api.php' },
		request: { post: () => Promise.resolve({ response: { status: 403, data: '<title>PRIVATE_TITLE</title><div class="errorbox">PRIVATE_RULE</div>' } }) },
	} as unknown as Parameters<typeof submitAbuseFilterForm>[0];
	await assert.rejects(() => submitAbuseFilterForm(api, 7, '/index.php', { wpFilterRules: 'PRIVATE_RULE' }),
		{ message: 'Failed to confirm save for AbuseFilter 7 (HTTP 403): server rejected the save or returned the editing form' });
});
