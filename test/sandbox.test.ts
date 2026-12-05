import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { MediaWikiApiError } from 'wiki-saikou';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { cleanSandboxes } from '#moegirl/sandbox-clean.ts';

const failed = () => Response.json({ errors: [{ code: 'badvalue', text: 'Sandbox lookup failed' }] });
const overLimit = () => Response.json({ query: { pages: [{ revisions: Array.from({ length: 2001 }, () => ({})) }] } });
const isLookupError = (error: unknown): boolean => MediaWikiApiError.is(error) && error.code === 'badvalue';

test('Sunday cleanup never writes when a required lookup fails', async (t) => {
	t.mock.method(Date, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
	for (const [failedLookup, expectedQueries] of [
		['sandbox count', 2],
		['stale pages', 4],
	] as const) {
		let slowCountCompleted = false;
		const actions: string[] = [];
		const api = new BotMediaWikiApi({
			baseURL: 'https://wiki.example.invalid/api.php',
			fexiosConfigs: {
				fetch: async (request) => {
					assert.ok(request instanceof Request);
					const params = await request.formData();
					actions.push(String(params.get('action') ?? new URL(request.url).searchParams.get('action')));
					if (failedLookup === 'sandbox count') {
						if (params.get('titles') === 'Draft:沙盒') {
							return failed();
						}
						assert.equal(params.get('titles'), 'Template:沙盒');
						await setTimeout(20);
						slowCountCompleted = true;
						return overLimit();
					}
					if (params.has('titles')) {
						return overLimit();
					}
					return params.get('gapprefix') === 'Sandbox/' ? failed() : Response.json({ query: { pages: [] } });
				},
			},
		});

		await assert.rejects(() => cleanSandboxes(api), isLookupError, failedLookup);
		if (failedLookup === 'sandbox count') {
			assert.equal(slowCountCompleted, true, 'waits for the other in-flight count');
		}
		assert.deepEqual(actions, Array<string>(expectedQueries).fill('query'), failedLookup);
	}
});
