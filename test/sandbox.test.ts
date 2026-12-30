import assert from 'node:assert/strict';
import process from 'node:process';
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

for (const blockedAction of ['delete', 'edit']) {
	test(`Sunday sandbox cleanup handles a protected ${blockedAction} without retrying or blocking other pages`, async (t) => {
		const { exitCode } = process;
		t.after(() => { process.exitCode = exitCode; });
		process.exitCode = undefined;
		t.mock.method(Date, 'now', () => Date.parse('2026-11-29T12:00:00Z'));
		const warnings = t.mock.method(console, 'warn', () => {});
		const writes: Array<[string, string]> = [];
		const api = new BotMediaWikiApi({
			baseURL: 'https://wiki.example.invalid/api.php',
			fexiosConfigs: {
				fetch: async (request) => {
					assert.ok(request instanceof Request);
					if (request.method === 'GET') {
						return Response.json({ query: { tokens: { csrftoken: 'mock-csrf' } } });
					}
					const params = await request.formData();
					const action = String(params.get('action') ?? new URL(request.url).searchParams.get('action'));
					const title = String(params.get('title') ?? params.get('titles'));
					if (action === 'delete' || action === 'edit') {
						writes.push([action, title]);
					}
					switch (action) {
						case 'delete': return Response.json(title === 'Draft:沙盒' && blockedAction === 'delete'
							? { errors: [{ code: 'protectedpage', text: 'Cannot delete' }] }
							: { 'delete': { title } });
						case 'edit': return Response.json(title === 'Draft:沙盒' && blockedAction === 'edit'
							? { errors: [{ code: 'titleprotected', text: 'Cannot recreate' }] }
							: { edit: { result: 'Success' } });
						case 'query':
							if (params.has('gapprefix')) {
								return Response.json({ query: { pages: [] } });
							}
							if (!params.has('inprop')) {
								return overLimit();
							}
							return Response.json({ query: { pages: [{
								title: 'Draft:沙盒',
								revisions: [{ content: 'Old text' }],
								protection: [{ type: 'move', level: 'sysop' }],
							}] } });
						default: throw new Error(`Unexpected action: ${action}`);
					}
				},
			},
		});
		await cleanSandboxes(api);
		assert.deepEqual(writes, [
			['delete', 'Draft:沙盒'],
			...blockedAction === 'edit' ? [ ['edit', 'Draft:沙盒'] ] : [],
			['delete', 'Template:沙盒'], ['edit', 'Template:沙盒'],
		]);
		assert.match(String(warnings.mock.calls[0]?.arguments[0]), /Draft:沙盒.*(?:protectedpage|titleprotected)/u);
		assert.equal(process.exitCode, blockedAction === 'edit' ? 1 : undefined);
		if (blockedAction === 'edit') {
			assert.match(String(warnings.mock.calls[1]?.arguments[0]), /原沙盒已删除，重建被保护拒绝；请人工恢复/u);
		}
	});
}

test('Sunday cleanup deletes only sandbox subpages older than 90 days and preserves recent public edits', async (t) => {
	const now = Date.parse('2026-11-29T12:00:00Z');
	t.mock.method(Date, 'now', () => now);
	const stamp = (days: number) => new Date(now - days * 86_400_000).toISOString();
	const actions: Array<[string, string]> = [];
	const api = new BotMediaWikiApi({
		baseURL: 'https://wiki.example.invalid/api.php',
		fexiosConfigs: {
			fetch: async (request) => {
				assert.ok(request instanceof Request);
				if (request.method === 'GET') {
					return Response.json({ query: { tokens: { csrftoken: 'mock-csrf' } } });
				}
				const params = await request.formData();
				const action = String(params.get('action') ?? new URL(request.url).searchParams.get('action'));
				if (action === 'delete') {
					const title = String(params.get('title'));
					actions.push([action, title]);
					return Response.json({ 'delete': { title } });
				}
				assert.equal(action, 'query');
				if (params.get('gapprefix') === '沙盒/') {
					return Response.json({ query: { pages: [
						{ title: 'Template:沙盒/old', revisions: [{ timestamp: stamp(91) }] },
						{ title: 'Template:沙盒/edge', revisions: [{ timestamp: stamp(90) }] },
						{ title: 'Template:沙盒/styles.css', revisions: [{ timestamp: stamp(120) }] },
					] } });
				}
				if (params.get('gapprefix') === 'Sandbox/') {
					return Response.json({ query: { pages: [
						{ title: 'Template:Sandbox/new', revisions: [{ timestamp: stamp(5) }] },
					] } });
				}
				if (!params.has('inprop')) {
					return Response.json({ query: { pages: [{ revisions: [] }] } });
				}
				return Response.json({ query: { pages: [{
					title: 'Draft:沙盒', revisions: [{ content: 'Recent manual edit' }],
					touched: new Date(now - 5 * 60_000).toISOString(),
					protection: [{ type: 'move', level: 'sysop' }],
				}] } });
			},
		},
	});
	await cleanSandboxes(api);
	assert.deepEqual(actions, [ ['delete', 'Template:沙盒/old'] ]);
});
