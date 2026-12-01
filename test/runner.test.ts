import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';

test('the bot runner forwards a page title with or without a task separator', async (t) => {
	const cwd = await mkdtemp(path.join(tmpdir(), 'wikibots-runner-'));
	t.after(() => rm(cwd, { recursive: true }));
	await Promise.all([
		mkdir(path.join(cwd, 'scripts')),
		mkdir(path.join(cwd, 'lib/runtime'), { recursive: true }),
		mkdir(path.join(cwd, 'sites/moegirl/tasks/anchor'), { recursive: true }),
	]);
	await Promise.all([
		copyFile(new URL('../scripts/run.ts', import.meta.url), path.join(cwd, 'scripts/run.ts')),
		writeFile(path.join(cwd, 'lib/runtime/colorConsole.ts'), 'export {};'),
		writeFile(
			path.join(cwd, 'sites/moegirl/tasks/anchor/fixAnchor.ts'),
			'console.log(JSON.stringify(process.argv.slice(2)));',
		),
	]);

	const title = 'Talk:A page with spaces';
	for (const separator of [ [], ['--'] ]) {
		const result = spawnSync(process.execPath, ['scripts/run.ts', 'anchor/fixAnchor', ...separator, title], {
			cwd,
			encoding: 'utf8',
		});
		assert.equal(result.status, 0, result.error?.message ?? result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), [title]);
	}
});
