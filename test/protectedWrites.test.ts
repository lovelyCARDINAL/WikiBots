import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { assertRevisionDeleteSuccess, isPageProtectionError, postWithTokenOrSkipProtected, safePostWithToken, warnPageProtection } from '#lib/api/retry.ts';
import { warnWriteDependency, withWikiWriteSummary } from '#lib/runtime/wikiWriteSummary.ts';

test('protected writes use a distinct log marker and appear as plain text in the Actions summary', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-protection-'));
	const path = join(directory, 'summary.md');
	const previous = process.env.GITHUB_STEP_SUMMARY;
	const { exitCode } = process;
	process.env.GITHUB_STEP_SUMMARY = path;
	t.after(async () => {
		process.exitCode = exitCode;
		if (previous === undefined) {
			delete process.env.GITHUB_STEP_SUMMARY;
		} else {
			process.env.GITHUB_STEP_SUMMARY = previous;
		}
		await rm(directory, { recursive: true, force: true });
	});
	const warning = t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'error', () => {});
	await withWikiWriteSummary(async () => {
		const response = {
			revisiondelete: { status: 'Failure' },
			errors: [{ code: 'cascadeprotected', text: 'Cannot write\n::error:: <i>see log</i>' }],
		};
		assert.throws(() => assertRevisionDeleteSuccess(response, 1), (error: unknown) => {
			assert.ok(isPageProtectionError(error));
			assert.ok(warnPageProtection(error, 'File:Example`name.png'));
			return true;
		});
		assert.equal(warnPageProtection(new MediaWikiApiError([
			{ code: 'protectedpage', text: 'Protected' }, { code: 'assertbotfailed', text: 'Other failure' },
		]), 'Not a pure protection refusal'), false);
		const api = {
			postWithToken: () => Promise.resolve({ data: { errors: [{ code: 'permissiondenied', text: 'Write rejected' }] } }),
		} as unknown as MediaWikiApi;
		await assert.rejects(postWithTokenOrSkipProtected(api, 'csrf', { action: 'protect', title: 'File:Failed.png' }),
			(error: unknown) => MediaWikiApiError.is(error) && error.code === 'permissiondenied');
		await safePostWithToken(api, 'csrf', { action: 'edit', title: 'File:SafeFailed.png' });
		const missingResult = {
			postWithToken: () => Promise.resolve({ data: {} }),
		} as unknown as MediaWikiApi;
		await assert.rejects(postWithTokenOrSkipProtected(missingResult, 'csrf', { action: 'delete', title: 'Sandbox' }, {
			confirm() {
				throw new Error('Deletion not confirmed');
			},
		}), /Deletion not confirmed/);
		const conflict = {
			postWithToken: () => Promise.reject(new MediaWikiApiError([{ code: 'editconflict', text: 'Conflict' }])),
		} as unknown as MediaWikiApi;
		await safePostWithToken(conflict, 'csrf', { action: 'edit', title: 'ConflictSkipped' }, { skipEditConflict: true });
		warnWriteDependency('发布索引', '有前置页面未写入');
	});
	assert.equal(warning.mock.callCount(), 3);
	assert.match(String(warning.mock.calls[0]?.arguments[0]), /^\[PROTECTED\].*cascadeprotected/u);
	const summary = await readFile(path, 'utf8');
	assert.match(summary, /### 页面保护跳过（1 次）/u);
	assert.ok(summary.includes('`File:Exampleˋname.png` · `cascadeprotected` · `Cannot write ::error:: <i>see log</i>`'));
	assert.ok(!summary.includes('Other failure'));
	assert.match(summary, /### 最终写入失败（3 次）/u);
	assert.match(summary, /### 未执行的后续步骤（1 次）/u);
	assert.ok(summary.includes('`protect(File:Failed.png)` · `Write rejected`'));
	assert.ok(summary.includes('`edit(File:SafeFailed.png)` · `Write rejected`'));
	assert.ok(summary.includes('`delete(Sandbox)` · `Deletion not confirmed`'));
	assert.ok(!summary.includes('ConflictSkipped'));
	assert.ok(summary.includes('`发布索引` · `有前置页面未写入`'));
});

test('only a skipped required write fails the task; independent operations still finish', async (t) => {
	const { exitCode } = process;
	t.after(() => { process.exitCode = exitCode; });
	process.exitCode = undefined;
	const warn = t.mock.method(console, 'warn', () => {});
	const error = t.mock.method(console, 'error', () => {});
	let attempts = 0;
	const protectedApi = {
		postWithToken: () => {
			attempts++;
			return Promise.reject(new MediaWikiApiError([{ code: 'protectedpage', text: 'Protected' }]));
		},
	} as unknown as MediaWikiApi;
	const postSuccessfulEdit = t.mock.fn(() => Promise.resolve({ data: { edit: { result: 'Success', nochange: true } } }));
	const successApi = { postWithToken: postSuccessfulEdit } as unknown as MediaWikiApi;

	const params = { action: 'edit', title: 'Example' };
	assert.equal(await safePostWithToken(protectedApi, 'csrf', params), undefined);
	warnWriteDependency('续跑', '已保存断点。');
	assert.equal(process.exitCode, undefined);
	assert.ok(await safePostWithToken(successApi, 'csrf', params, { required: true }));
	assert.equal(postSuccessfulEdit.mock.callCount(), 1);
	assert.equal(process.exitCode, undefined);

	assert.equal(await safePostWithToken(protectedApi, 'csrf', params, { required: true }), undefined);
	assert.equal(process.exitCode, 1);
	assert.ok(await safePostWithToken(successApi, 'csrf', params, { required: true }));
	assert.equal(postSuccessfulEdit.mock.callCount(), 2);
	assert.equal(process.exitCode, 1);
	assert.equal(attempts, 2);
	assert.equal(error.mock.callCount(), 0);
	assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /必要写入已跳过/u);
});
