import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import { test } from 'node:test';
import { stripVTControlCharacters } from 'node:util';

test('the bot console uses Beijing time for GitHub Actions log prefixes only', () => {
	const script = `
		import { mock } from 'node:test';
		import logger from './lib/runtime/logger.ts';
		mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-03T16:00:05.678Z') });
		logger.start('Example');
		console.info('Plain console message');
		logger.warn('Logger warning');
	`;

	for (const [githubActions, expected] of [
		['true', '00:00:05'],
		['false', '16:00:05'],
	]) {
		const result = spawnSync(process.execPath, [
			'--import', './lib/runtime/colorConsole.ts', '--input-type=module', '--eval', script,
		], {
			cwd: new URL('..', import.meta.url),
			encoding: 'utf8',
			env: { ...process.env, GITHUB_ACTIONS: githubActions, NO_COLOR: undefined, FORCE_COLOR: '1', TZ: 'America/New_York' },
		});
		assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		assert.deepEqual(stripVTControlCharacters(result.stdout).trimEnd().split('\n'), [
			`[${expected}]  START  Example 2026-12-03T16:00:05.678Z`,
			`[${expected}] [INFO] Plain console message`,
		]);
		assert.ok(stripVTControlCharacters(result.stderr).split('\n').includes(`[${expected}] [WARN] Logger warning`), result.stderr);
	}
});

test('the bot console preserves preformatted output and Actions groups', () => {
	const result = spawnSync(process.execPath, [
		'--import', './lib/runtime/colorConsole.ts', '--input-type=module', '--eval',
		'console.log("::notice::verbatim"); console.info("\\u001B[31mred\\u001B[0m"); console.group("first", 2); console.groupCollapsed("second"); console.groupEnd(); console.warn("[PROTECTED] blocked");',
	], {
		cwd: new URL('..', import.meta.url),
		encoding: 'utf8',
		env: { ...process.env, GITHUB_ACTIONS: 'true', NO_COLOR: undefined, FORCE_COLOR: '1' },
	});
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(stripVTControlCharacters(result.stdout).trimEnd().split('\n'), [
		'::notice::verbatim', 'red', '::group::first 2', '::group::second', '::endgroup::',
	]);
	assert.match(stripVTControlCharacters(result.stderr), /\[WARN:PROTECTED\] blocked/u);
});
