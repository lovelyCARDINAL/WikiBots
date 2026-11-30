import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import moment from 'moment';
import { MediaWikiApiError } from 'wiki-saikou';
import { cleanSandboxes } from '../src/Clean/sandbox.ts';
import { BotMediaWikiApi } from '../src/utils/core/mediaWikiApi.ts';

const failed = () => Response.json({ errors: [{ code: 'badvalue', text: 'Sandbox lookup failed' }] });
const overLimit = () => Response.json({ query: { pages: [{ revisions: Array.from({ length: 2001 }, () => ({})) }] } });
const isLookupError = (error: unknown): boolean => MediaWikiApiError.is(error) && error.code === 'badvalue';

test('Sunday cleanup waits for both sandbox counts and performs no writes after a failed count', async (t) => {
	t.mock.method(moment, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
	let slowReadCompleted = false;
	const actions: string[] = [];
	const api = new BotMediaWikiApi({
		baseURL: 'https://wiki.example.invalid/api.php',
		fexiosConfigs: {
			fetch: async (request) => {
				assert.ok(request instanceof Request);
				const params = await request.formData();
				actions.push(String(params.get('action') ?? new URL(request.url).searchParams.get('action')));
				if (params.get('titles') === 'Draft:沙盒') {
					return failed();
				}
				assert.equal(params.get('titles'), 'Template:沙盒');
				await setTimeout(20);
				slowReadCompleted = true;
				return overLimit();
			},
		},
	});

	await assert.rejects(() => cleanSandboxes(api), isLookupError);
	assert.equal(slowReadCompleted, true);
	assert.deepEqual(actions, ['query', 'query']);
});

test('Sunday cleanup performs no writes when a stale-page lookup fails after the sandbox counts', async (t) => {
	t.mock.method(moment, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
	const actions: string[] = [];
	const api = new BotMediaWikiApi({
		baseURL: 'https://wiki.example.invalid/api.php',
		fexiosConfigs: {
			fetch: async (request) => {
				assert.ok(request instanceof Request);
				const params = await request.formData();
				actions.push(String(params.get('action') ?? new URL(request.url).searchParams.get('action')));
				if (params.has('titles')) {
					return overLimit();
				}
				return params.get('gapprefix') === 'Sandbox/' ? failed() : Response.json({ query: { pages: [] } });
			},
		},
	});

	await assert.rejects(() => cleanSandboxes(api), isLookupError);
	assert.deepEqual(actions, ['query', 'query', 'query', 'query']);
});
