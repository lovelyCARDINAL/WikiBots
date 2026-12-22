import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import clientLogin from '#lib/api/clientLogin.ts';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { privateWikiError, withPrivateWikiLogs } from '#lib/runtime/wikiLogPolicy.ts';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import { logRevisionSuppressionCounts } from '#moegirl/lib/suppress-helper.ts';

const privateText = 'NOT-FOR-OUTPUT private title or user';
const target = { action: 'userrights', user: privateText };

test('a private task hides success payloads, identities, exceptions and Actions summary rows', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-private-'));
	const summary = join(directory, 'summary.md');
	const previousSummary = process.env.GITHUB_STEP_SUMMARY;
	const previousExitCode = process.exitCode;
	process.env.GITHUB_STEP_SUMMARY = summary;
	process.exitCode = undefined;
	t.after(async () => {
		process.exitCode = previousExitCode;
		if (previousSummary === undefined) {
			delete process.env.GITHUB_STEP_SUMMARY;
		} else {
			process.env.GITHUB_STEP_SUMMARY = previousSummary;
		}
		await rm(directory, { recursive: true, force: true });
	});
	const logs: string[] = [];
	const capture = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
	t.mock.method(console, 'log', capture);
	t.mock.method(console, 'warn', capture);
	t.mock.method(console, 'error', capture);

	const loginApi = {
		config: { baseURL: 'https://wiki.example.invalid/api.php' },
		postWithToken: () => Promise.resolve({ data: { clientlogin: { status: 'PASS', username: privateText } } }),
	} as unknown as MediaWikiApi;
	const successResponse = { data: { userrights: { user: privateText } } };
	const okApi = { postWithToken: () => Promise.resolve(successResponse) } as unknown as MediaWikiApi;
	const failedApi = (code: string) => ({
		postWithToken: () => Promise.reject(new MediaWikiApiError([{ code, text: privateText }])),
	}) as unknown as MediaWikiApi;

	await runTask('Private synthetic task', async () => {
		await clientLogin(loginApi, privateText, 'test-password');
		assert.equal(await safePostWithToken(okApi, 'csrf', target), successResponse);
		assert.equal(await safePostWithToken(failedApi('protectedpage'), 'csrf', target), undefined);
		assert.equal(await safePostWithToken(failedApi('permissiondenied'), 'csrf', target), undefined);
		markTaskIncomplete(privateText, privateText);
		logRevisionSuppressionCounts({ revisiondelete: { items: [{ status: 'Success' }, { status: 'Fail' }] } }, 2);
		throw Object.assign(new Error(privateText), { status: 503 });
	}, { privateLogs: true });

	assert.equal(process.exitCode, 1);
	const privateOutput = logs.join('\n');
	assert.doesNotMatch(privateOutput, /NOT-FOR-OUTPUT|test-password/u);
	assert.match(privateOutput, /授权或页面权限不足/u);
	assert.match(privateOutput, /HTTP 503/u);
	assert.match(privateOutput, /尝试 2 条，确认成功 1 条，未确认 1 条/u);
	const summaryText = await readFile(summary, 'utf8');
	assert.doesNotMatch(summaryText, /NOT-FOR-OUTPUT/u);
	assert.match(summaryText, /最终写入失败（1 次）/u);
	assert.match(summaryText, /页面保护跳过（1 次）/u);

	await safePostWithToken(okApi, 'csrf', target);
	assert.match(logs.at(-1) ?? '', /NOT-FOR-OUTPUT/u);
});

test('private API retries keep the attempts but log only the safe failure category', async (t) => {
	const warning = t.mock.method(console, 'warn', () => {});
	let attempts = 0;
	const api = new BotMediaWikiApi({
		baseURL: 'https://wiki.example.invalid/api.php',
		fexiosConfigs: {
			fetch: () => {
				attempts++;
				return Promise.resolve(attempts === 1
					? Response.json({ errors: [{ code: 'maxlag', text: privateText }] })
					: Response.json({ query: { pages: [] } }));
			},
		},
	});
	const { data } = await withPrivateWikiLogs(() => api.post(
		{ action: 'query', titles: privateText },
		{ retry: 2, retryDelay: 0 },
	));
	assert.equal(attempts, 2);
	assert.deepEqual(data, { query: { pages: [] } });
	const messages = warning.mock.calls.flatMap(({ arguments: args }) => args.map(String)).join('\n');
	assert.match(messages, /站点限流或暂不可写/u);
	assert.doesNotMatch(messages, /NOT-FOR-OUTPUT/u);
	assert.equal(privateWikiError(new MediaWikiApiError([{ code: privateText, text: privateText }])), '操作失败');
});
