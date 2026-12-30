import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readRetiredInterfacePaths } from '../tasks/moegirl/lib/interface-deploy.ts';
import { readHistoricalGadgetPublications, verifyHistoricalInterfaceSource, verifyHistoricalWidgetSource } from '../tasks/moegirl/lib/interface-retirement.ts';

test('retirement verifies old per-site manifests, exact package titles, and pinned source ancestry', async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), 'interface-retirement-'));
	try {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
		const put = async (file: string, content: string) => {
			await mkdir(path.join(repo, path.dirname(file)), { recursive: true });
			await writeFile(path.join(repo, file), content);
		};
		git('init', '-q');
		git('config', 'user.name', 'Fixture');
		git('config', 'user.email', 'fixture@example.test');
		const definition = 'src/gadgets/Example/definition.yaml';
		const source = 'src/gadgets/Example/Gadget-Example.js';
		await put(definition, '_sites: [zh]\n_files: [Gadget-Example.js, Gadget-generated.css]\n');
		await put(source, 'example();');
		await put('widgets/zh/Example/readme.wiki', 'documentation');
		await put('packages/Example/artifacts.yaml', '- Gadget-generated.css\n');
		git('add', '-A');
		git('commit', '-qm', 'add resource');
		const before = git('rev-parse', 'HEAD');
		await put(definition, '_sites: [commons]\n_files: [Gadget-Example.js]\n');
		await rm(path.join(repo, 'packages/Example/artifacts.yaml'));
		await rm(path.join(repo, 'widgets/zh/Example'), { recursive: true });
		git('add', '-A');
		git('commit', '-qm', 'move source and remove artifact');
		const current = git('rev-parse', 'HEAD');
		assert.ok((await readRetiredInterfacePaths(repo)).includes('widgets/zh/Example/readme.wiki'));
		const widgetLink = 'blob/master/widgets/zh/Example';
		assert.equal(await verifyHistoricalWidgetSource(repo, current, 'zh', 'Widget:Example', widgetLink, before), true);
		assert.equal(await verifyHistoricalWidgetSource(repo, current, 'commons', 'Widget:Example', widgetLink, before), true);
		assert.equal(await verifyHistoricalWidgetSource(repo, current, 'zh', 'Widget:Example', widgetLink, current), false);
		assert.equal(await verifyHistoricalWidgetSource(repo, current, 'zh', 'Widget:Other', widgetLink, before), false);
		assert.equal(await verifyHistoricalWidgetSource(repo, current, 'zh', 'Widget:Example', 'blob/master/widgets/commons/Example', before), false);
		const history = await readHistoricalGadgetPublications(repo, current);
		assert.deepEqual(history.get('zh'), new Set(['MediaWiki:Gadget-Example.js', 'MediaWiki:Gadget-generated.css']));
		assert.deepEqual(history.get('commons'), new Set(['MediaWiki:Gadget-Example.js']));
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `tree/${before}/packages/Example`, 'MediaWiki:Gadget-generated.css', new Set()), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, 'tree/master/packages/Example', 'MediaWiki:Gadget-generated.css', new Set(), before), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, 'tree/master/packages/Example', 'MediaWiki:Gadget-generated.css', new Set(), current), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, 'tree/master/packages/Example', 'MediaWiki:Gadget-generated.css', new Set()), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `tree/${current}/packages/Example`, 'MediaWiki:Gadget-generated.css', new Set()), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `tree/${before}/packages/Example`, 'MediaWiki:Gadget-other.css', new Set()), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `tree/${before}`, 'MediaWiki:Gadget-generated.css', new Set()), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `blob/${before}/${source}`, 'MediaWiki:Gadget-Example.js', new Set()), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, before, `blob/${current}/${source}`, 'MediaWiki:Gadget-Example.js', new Set()), false);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `blob/master/${source}`, 'MediaWiki:Gadget-Example.js', new Set()), true);
		const virtual = 'blob/master/src/gadgets/Example/Gadget-generated.css';
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, virtual, 'MediaWiki:Gadget-generated.css', new Set(), before), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, virtual, 'MediaWiki:Gadget-generated.css', new Set(), current), false);
		const gone = 'src/global/zh/Legacy.js';
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `blob/master/${gone}`, 'MediaWiki:Legacy.js', new Set([gone])), true);
		assert.equal(await verifyHistoricalInterfaceSource(repo, current, `blob/master/${gone}`, 'MediaWiki:Legacy.js', new Set()), false);
		// Invalid historical definitions must not establish any publication.
		await put(definition, '_sites: [zh, invalid]\n_files: [Gadget-NeverPublished.js]\n');
		git('add', '-A');
		git('commit', '-qm', 'invalid site');
		await put(definition, '_sites: [zh\n_files: [Gadget-NeverPublished.js]\n');
		git('add', '-A');
		git('commit', '-qm', 'malformed yaml');
		const invalid = git('rev-parse', 'HEAD');
		assert.deepEqual(await readHistoricalGadgetPublications(repo, invalid), history);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});
