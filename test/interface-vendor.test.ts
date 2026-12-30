import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createInterfaceCommitReader } from '../tasks/moegirl/lib/interface-commit.ts';
import { prepareInterfaceWrite } from '../tasks/moegirl/lib/interface-deploy.ts';
import { verifyHistoricalInterfaceSource } from '../tasks/moegirl/lib/interface-retirement.ts';
import { createInterfaceVendorReader } from '../tasks/moegirl/lib/interface-vendor.ts';

test('dependency attribution uses the matching recipe and locked packages, not unrelated changes', async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), 'interface-vendor-'));
	try {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
		const put = async (file: string, content: string) => {
			const name = path.join(repo, file);
			await mkdir(path.dirname(name), { recursive: true });
			await writeFile(name, content);
		};
		const save = (subject: string) => {
			git('add', '-A');
			git('commit', '-qm', subject);
			return git('rev-parse', 'HEAD');
		};
		git('init', '-q');
		git('config', 'user.name', 'Fixture');
		git('config', 'user.email', 'mapped@example.test');
		await put('.mailmap', '映射作者 <mapped@example.test>\n');
		const vendor = 'scripts/vendor/targets.yaml';
		const browserify = 'scripts/browserify/targets.yaml';
		const recipe = (css: string) => [
			{ moduleName: 'prism', distFilePath: 'widget.js', gadget: { name: 'Prism', fileName: 'Gadget-Prism.js' } },
			{ moduleName: 'prism', distFilePath: css, gadget: { name: 'Prism', fileName: 'Gadget-Prism.css' } },
			{ moduleName: 'other', distFilePath: 'other.js', gadget: { name: 'Other', fileName: 'Gadget-Other.js' } },
		];
		await put(vendor, JSON.stringify(recipe('old.css')));
		await put(browserify, JSON.stringify([
			{ module: 'bundle', entry: 'Bundle', gadget: { name: 'Bundle', fileName: 'Gadget-Bundle.js' } },
		]));
		const lock = {
			'node_modules/prism': { version: '1', integrity: 'hash1', resolved: 'https://registry.example.test/a' },
			'node_modules/bundle': { version: '1', dependencies: { nested: '1' } },
			'node_modules/bundle/node_modules/nested': { version: '1' },
			'node_modules/nested': { version: '100' },
			'node_modules/other': { version: '1' },
		};
		const storeLock = () => put('package-lock.json', JSON.stringify({ packages: lock }));
		await storeLock();
		save('initial recipes');
		lock['node_modules/prism'].version = '2';
		lock['node_modules/prism'].integrity = 'hash2';
		await storeLock();
		const prism = save('upgrade prism');
		await put(vendor, JSON.stringify(recipe('new.css')));
		const style = save('change only Prism CSS recipe');
		lock['node_modules/bundle/node_modules/nested'].version = '2';
		await storeLock();
		const bundle = save('upgrade nested bundle dependency');
		lock['node_modules/nested'].version = '101';
		lock['node_modules/other'].version = '2';
		lock['node_modules/prism'].resolved = 'https://mirror.example.test/a';
		await storeLock();
		const snapshot = save('update unrelated packages and registry mirrors');
		const read = await createInterfaceVendorReader(repo, snapshot);
		const script = await read('MediaWiki:Gadget-Prism.js');
		assert.deepEqual(script, { commit: prism, manifest: vendor });
		assert.deepEqual(await read('MediaWiki:Gadget-Prism.css'), { commit: style, manifest: vendor });
		assert.deepEqual(await read('MediaWiki:Gadget-Bundle.js'), { commit: bundle, manifest: browserify });
		assert.deepEqual(await read('MediaWiki:Gadget-Other.js'), { commit: snapshot, manifest: vendor });
		assert.equal(await read('MediaWiki:Gadget-Missing.js'), undefined);
		const author = await (await createInterfaceCommitReader(repo, snapshot))([], prism);
		assert.ok(author);
		const planned = prepareInterfaceWrite(
			{ site: 'zh', title: 'MediaWiki:Gadget-Prism.js', baseRevision: null, text: 'run();' },
			undefined,
			snapshot,
			author,
			undefined,
			script.manifest,
		);
		assert.ok(planned.text.includes('tree/master/scripts/vendor|user=[[U:映射作者]]'));
		assert.ok(planned.summary?.includes(`/commit/${prism}|`));
		for (const [title, source] of [ ['Gadget-Prism.css', vendor], ['Gadget-Bundle.js', browserify] ] as const) {
			const result = prepareInterfaceWrite(
				{ site: 'zh', title: `MediaWiki:${title}`, baseRevision: null, text: title.endsWith('.css') ? 'a{color:red}' : 'run();' },
				undefined,
				snapshot,
				author,
				undefined,
				source,
			);
			assert.ok(result.text.includes(`tree/master/${source.replace('/targets.yaml', '')}|user=[[U:映射作者]]`));
			assert.doesNotMatch(result.text, /\|message=/);
		}
		assert.equal(await verifyHistoricalInterfaceSource(repo, snapshot, `blob/${snapshot}/${vendor}`, planned.title, new Set()), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, snapshot, `blob/${snapshot}/${browserify}`, planned.title, new Set()), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, snapshot, 'tree/master/scripts/vendor', planned.title, new Set(), prism), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, snapshot, 'tree/master/scripts/browserify', planned.title, new Set(), prism), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, snapshot, 'tree/master/scripts/vendor', planned.title, new Set()), false);
		// A browserify builder change belongs to the bundled output only.
		await put('scripts/browserify/index.js', '// modified builder');
		const builder = save('browserify builder change');
		const readBuilder = await createInterfaceVendorReader(repo, builder);
		assert.deepEqual(await readBuilder('MediaWiki:Gadget-Bundle.js'), { commit: builder, manifest: browserify });
		assert.deepEqual(await readBuilder('MediaWiki:Gadget-Prism.js'), { commit: prism, manifest: vendor });
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});
