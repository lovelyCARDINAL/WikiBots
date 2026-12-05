import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createInterfaceCommitReader } from '../tasks/moegirl/lib/interface-commit.ts';
import { interfaceArtifactSourcePaths, interfaceHistoryContributor } from '../tasks/moegirl/lib/interface-source-commit.ts';

test('package credit is limited to the artifact input and GHIAHistory credits the actual contributor', async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), 'interface-source-commit-'));
	try {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
		const put = async (file: string, content: string) => {
			await mkdir(path.join(repo, path.dirname(file)), { recursive: true });
			await writeFile(path.join(repo, file), content);
		};
		const commit = (message: string) => {
			git('add', '-A');
			git('commit', '-qm', message);
			return git('rev-parse', 'HEAD');
		};
		git('init', '-q');
		git('config', 'user.name', 'Fixture');
		git('config', 'user.email', 'fixture@example.test');
		const pkg = 'packages/Popups';
		await put('.mailmap', '萌百名 <fixture@example.test>\n');
		await put(`${pkg}/scripts/build-css.js`, 'build();');
		await put(`${pkg}/scripts/build.js`, 'build();');
		const ledger = 'src/global/zh/GHIAHistory.json';
		await put(ledger, '{}');
		commit('initial');
		await put(`${pkg}/src/index.ts`, 'run();');
		const scriptChange = commit('change JS source');
		await put(`${pkg}/src/css/styles.scss`, 'body{}');
		const cssChange = commit('change CSS source');
		await put(`${pkg}/scripts/terser-check.js`, 'test();');
		commit('only change a test');
		const added = { commit: scriptChange, changedFiles: 1, datetime: '2026-12-05T05:35:00.000Z' };
		const json = JSON.stringify({ 'U:萌百名': [added] });
		await put(ledger, json);
		const snapshot = commit('generated report');
		const read = await createInterfaceCommitReader(repo, snapshot);
		assert.equal((await read(await interfaceArtifactSourcePaths(repo, 'Gadget-Popups.js', pkg)))?.sha, scriptChange);
		assert.equal((await read(await interfaceArtifactSourcePaths(repo, 'Gadget-Popups.css', pkg)))?.sha, cssChange);
		assert.equal(await interfaceHistoryContributor(repo, snapshot, json, '{"_addText":"old deployment"}'), scriptChange);
		assert.equal(await interfaceHistoryContributor(repo, snapshot, json), scriptChange);
		assert.equal(await interfaceHistoryContributor(repo, snapshot, json, json), undefined);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});
