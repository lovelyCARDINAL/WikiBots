import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError } from 'wiki-saikou';
import { assertRevisionDeleteSuccess, isPageProtectionError, warnPageProtection } from '#lib/api/retry.ts';
import { recordWriteFailure, warnWriteDependency, withWikiWriteSummary } from '#lib/runtime/wikiWriteSummary.ts';

test('protected writes use a distinct log marker and appear as plain text in the Actions summary', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-protection-'));
	const path = join(directory, 'summary.md');
	const previous = process.env.GITHUB_STEP_SUMMARY;
	process.env.GITHUB_STEP_SUMMARY = path;
	t.after(async () => {
		if (previous === undefined) {
			delete process.env.GITHUB_STEP_SUMMARY;
		} else {
			process.env.GITHUB_STEP_SUMMARY = previous;
		}
		await rm(directory, { recursive: true, force: true });
	});
	const warning = t.mock.method(console, 'warn', () => {});
	await withWikiWriteSummary(() => {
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
		recordWriteFailure('File:Failed.png', 'Write rejected');
		warnWriteDependency('发布索引', '有前置页面未写入');
	});
	assert.equal(warning.mock.callCount(), 2);
	assert.match(String(warning.mock.calls[0]?.arguments[0]), /^\[PROTECTED\].*cascadeprotected/u);
	const summary = await readFile(path, 'utf8');
	assert.match(summary, /### 页面保护跳过（1 次）/u);
	assert.ok(summary.includes('`File:Exampleˋname.png` · `cascadeprotected` · `Cannot write ::error:: <i>see log</i>`'));
	assert.ok(!summary.includes('Other failure'));
	assert.match(summary, /### 最终写入失败（1 次）/u);
	assert.match(summary, /### 未执行的后续步骤（1 次）/u);
	assert.ok(summary.includes('`File:Failed.png` · `Write rejected`'));
	assert.ok(summary.includes('`发布索引` · `有前置页面未写入`'));
});
