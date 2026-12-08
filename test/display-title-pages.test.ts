import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { fetchReadableRevisionPages, getRevisionContentBatchSize, paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { fetchDisplayTitlePages } from '#moegirl/lib/display-title-pages.ts';

const page = (pageid: number) => ({ pageid, title: `Page ${pageid}`, revisions: [{ content: 'example' }] });
const denied = { code: 'accessdenied', module: 'query+revisions', text: '您不被允许查看该页面。' };

function client(read: (params: FormData) => object, enabled = true): BotMediaWikiApi {
	return new BotMediaWikiApi({
		baseURL: 'https://wiki.example.invalid/api.php',
		skipRestrictedPageReads: enabled,
		fexiosConfigs: { fetch: async (request) => {
			assert(request instanceof Request);
			return Response.json(read(await request.formData()));
		} },
	});
}

test('display title scan keeps the generator fast path and all continuation tokens', async () => {
	let calls = 0;
	const api = client((params) => {
		calls++;
		assert.equal(params.get('generator'), 'embeddedin');
		assert.equal(params.get('prop'), 'revisions');
		assert.equal(params.get('rvprop'), 'content');
		if (calls === 2) {
			assert.equal(params.get('geicontinue'), 'next');
			assert.equal(params.get('continue'), 'g||');
		}
		return {
			...calls === 1 && { 'continue': { 'continue': 'g||', geicontinue: 'next' } },
			query: { pages: [page(calls)] },
		};
	});
	assert.deepEqual((await Array.fromAsync(fetchDisplayTitlePages(api))).map(({ pageid }) => pageid), [1, 2]);
	assert.equal(calls, 2);
});

test('display title scan skips and identifies all restricted pages and retains allowed siblings', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const calls: string[] = [];
	const api = client((params) => {
		if (params.get('generator')) {
			if (params.get('prop') === 'info') {
				calls.push('metadata');
				assert.equal(params.get('rvprop'), null);
				return { query: { pages: [1, 2, 3, 4].map((pageid) => ({ pageid })) } };
			}
			assert.equal(params.get('prop'), 'revisions');
			calls.push('generator');
			return params.get('geicontinue') ? { errors: [denied, denied] } : {
				'continue': { 'continue': 'g||', geicontinue: 'next' },
				query: { pages: { 1: page(1) } },
			};
		}
		assert.equal(params.get('prop'), 'revisions');
		assert.equal(params.get('rvsection'), '0');
		const batch = String(params.get('pageids'));
		calls.push(batch);
		const ids = batch.split('|').map(Number);
		return ids.some((id) => id === 2 || id === 3)
			? { errors: [denied] }
			: { query: { pages: ids.map(page) } };
	});
	assert.deepEqual((await Array.fromAsync(fetchDisplayTitlePages(api))).map(({ pageid }) => pageid), [1, 4]);
	assert.deepEqual(calls, ['generator', 'generator', 'metadata', '2|3|4', '2|3', '2', '3', '4']);
	assert.deepEqual(warn.mock.calls.map(({ arguments: [arg] }) => String(arg).split(' 跳过:')[0]), [
		'[PROTECTED] embeddedin', '[PROTECTED] pageids=2', '[PROTECTED] pageids=3',
	]);
});

test('partial generator properties are not emitted twice after fallback', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const api = client((params) => {
		if (params.get('prop') === 'info') {
			assert.equal(params.get('gcmtitle'), 'Category:Example');
			assert.equal(params.get('cllimit'), null);
			return { query: { pages: [{ pageid: 1 }] } };
		}
		assert.equal(params.get('prop'), 'revisions|categories');
		assert.equal(params.get('cllimit'), 'max');
		if (params.get('pageids')) {
			assert.equal(params.get('generator'), null);
			return { query: { pages: [{ ...page(1), categories: [{ title: 'Category:Kept' }] }] } };
		}
		return params.get('clcontinue') ? { errors: [denied] } : {
			'continue': { 'continue': 'g||', clcontinue: 'next' },
			query: { pages: [{ ...page(1), categories: [{ title: 'Category:Discarded' }] }] },
		};
	});
	const pages = await fetchReadableRevisionPages(api, {
		generator: 'categorymembers', gcmtitle: 'Category:Example', prop: 'revisions|categories', rvprop: 'content', cllimit: 'max',
	});
	assert.deepEqual(pages, [{ ...page(1), categories: [{ title: 'Category:Kept' }] }]);
});

test('other wikis, global denials, unrelated denials, and mixed API failures are not masked', async () => {
	for (const [enabled, errors] of [
		[false, [denied] ],
		[true, [{ code: 'action-notallowed', text: 'Unauthorized API call' }] ],
		[true, [{ code: 'permissiondenied', text: 'Not allowed' }] ],
		[true, [denied, { code: 'assertuserfailed', text: 'Session lost' }] ],
	] as const) {
		let calls = 0;
		const api = client(() => {
			calls++;
			return { errors };
		}, enabled);
		await assert.rejects(Array.fromAsync(paginateReadableRevisions(api, { prop: 'revisions', rvprop: 'content', pageids: '1|2' })));
		assert.equal(calls, 1);
	}
});

test('a restricted prerequisite stops its writes, warns, and fails the task', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const { exitCode } = process;
	t.after(() => {
		process.exitCode = exitCode;
	});
	process.exitCode = undefined;
	const api = client(() => ({ errors: [denied] }));
	let writes = 0;
	await runTask('Required config', async () => {
		await api.post({ prop: 'revisions', rvprop: 'content', titles: 'Required config' });
		writes++;
	});
	assert.equal(writes, 0);
	assert.equal(process.exitCode, 1);
	assert.match(String(warn.mock.calls[0]?.arguments[0]), /^\[PROTECTED\] Required config/u);
});

test('Detailed revision reads identify only denied singleton page IDs', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const api = client((params) => {
		const ids = String(params.get('pageids')).split('|').map(Number);
		return ids.includes(2) ? { errors: [denied] } : { query: { pages: ids.filter((id) => id !== 3).map(page) } };
	});
	const restricted: number[] = [];
	const pages = await fetchReadableRevisionPages(api, {
		pageids: '1|2|3', prop: 'revisions', rvprop: 'content',
	}, undefined, (id) => restricted.push(id));
	assert.deepEqual(pages.map(({ pageid }) => pageid), [1]);
	assert.deepEqual(restricted, [2]);
});

test('Revision content uses up to 500 explicitly selected pages with high limits', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const calls: number[] = [];
	let rightsQueries = 0;
	const candidates = Array.from({ length: 501 }, (_, index) => index + 1);
	const api = client((params) => {
		if (params.get('meta') === 'userinfo') {
			assert.equal(params.get('uiprop'), 'rights');
			rightsQueries++;
			return { query: { userinfo: { rights: ['apihighlimits'] } } };
		}
		if (params.get('generator')) {
			return params.get('prop') === 'info'
				? { query: { pages: candidates.map((pageid) => ({ pageid })) } }
				: { errors: [denied] };
		}
		const ids = String(params.get('pageids')).split('|').map(Number);
		calls.push(ids.length);
		const next = params.get('rvcontinue');
		return !next && ids.length > 1 ? {
			'continue': { 'continue': '||', rvcontinue: 'next' },
			query: { pages: ids.slice(0, 1).map(page) },
		} : { query: { pages: (next ? ids.slice(1) : ids).map(page) } };
	});
	assert.equal(await getRevisionContentBatchSize(api, 50), 50);
	assert.equal(rightsQueries, 0);
	const pages = await fetchReadableRevisionPages(api, {
		generator: 'categorymembers', gcmtitle: 'Category:Example', prop: 'revisions', rvprop: 'content',
	});
	assert.deepEqual(pages.map(({ pageid }) => pageid), candidates);
	assert.deepEqual(calls, [500, 500, 1]);
	assert.equal(await getRevisionContentBatchSize(api, 501), 500);
	assert.equal(rightsQueries, 1);
});

test('Revision content keeps the standard API limit without elevated permissions', async () => {
	let rightsQueries = 0;
	const api = client((params) => {
		assert.equal(params.get('meta'), 'userinfo');
		rightsQueries++;
		return { query: { userinfo: { rights: ['read'] } } };
	});
	assert.equal(await getRevisionContentBatchSize(api, 501), 50);
	assert.equal(await getRevisionContentBatchSize(api, 501), 50);
	assert.equal(rightsQueries, 1);
});

test('Temporary rights lookup failures fall back without hiding denied access or caching a lower limit', async (t) => {
	const warn = t.mock.method(console, 'warn', () => {});
	const transient = new MediaWikiApiError([{ code: 'maxlag', text: 'Busy server' }]);
	const forbidden = new MediaWikiApiError([{ code: 'assertuserfailed', text: 'Session lost' }]);
	let attempts = 0;
	const api = {
		post: () => {
			attempts++;
			if (attempts === 1) {
				return Promise.reject(transient);
			}
			if (attempts === 2) {
				return Promise.reject(forbidden);
			}
			return Promise.resolve({ data: { query: { userinfo: { rights: ['apihighlimits'] } } } });
		},
	} as unknown as MediaWikiApi;
	assert.equal(await getRevisionContentBatchSize(api, 501), 50);
	await assert.rejects(getRevisionContentBatchSize(api, 501), forbidden);
	assert.equal(await getRevisionContentBatchSize(api, 501), 500);
	assert.equal(await getRevisionContentBatchSize(api, 501), 500);
	assert.equal(attempts, 3);
	assert.equal(warn.mock.callCount(), 1);
});
