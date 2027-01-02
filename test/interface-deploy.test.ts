import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
	collectInterfacePages, findInterfaceSource, findInterfaceWidgetSource, formatInterfaceUnusedAt, interfaceSites, normalizeInterfaceEditText, normalizeInterfacePage, planInterfaceEdit, planInterfaceUnused, prepareInterfaceWrite, readGhiaOriginalPath, retiredInterfaceTitle, selectInterfaceSites,
} from '../tasks/moegirl/lib/interface-deploy.ts';
import { definitionResourceTitles, formatGadgetsDefinition, generateGadgetsDefinition, planGadgetsDefinition } from '../tasks/moegirl/lib/interface-gadgets-definition.ts';

function sampleCommit(sha: string) {
	return { sha, subject: '界管库部署', author: '[[U:示例作者]]', coAuthors: [] };
}

test('interface fallback defaults to both sites and accepts explicitly selected sites and titles', () => {
	assert.deepEqual(selectInterfaceSites(''), interfaceSites);
	assert.deepEqual(selectInterfaceSites('all'), interfaceSites);
	assert.deepEqual(selectInterfaceSites('commons'), ['commons']);
	assert.throws(() => selectInterfaceSites('en'), /站点/);
	assert.equal(normalizeInterfacePage('Common.js'), 'MediaWiki:Common.js');
	assert.equal(normalizeInterfacePage('媒体维基:Common.js'), 'MediaWiki:Common.js');
	assert.equal(normalizeInterfacePage('Widget:BatchEdit'), 'Widget:BatchEdit');
	assert.equal(normalizeInterfacePage('微件:BatchEdit'), 'Widget:BatchEdit');
	assert.throws(() => normalizeInterfacePage('Widget:BatchEdit/doc'), /有效的 Widget/);
	assert.equal(normalizeInterfacePage('mediawiki:gadgets-definition'), 'MediaWiki:Gadgets-definition');
	assert.equal(normalizeInterfacePage('MediaWiki:Example file.js'), 'MediaWiki:Example_file.js');
});

test('interface fallback maps shared gadget assets, site globals, user groups and source JSON', async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'interface-deploy-'));
	try {
		const files = {
			'src/gadgets/a/definition.yaml': '_sites: [zh]\n_files: [Gadget-a.js, Gadget-data.json]\n',
			'src/gadgets/a/Gadget-data.json': '{}',
			'src/gadgets/b/definition.yaml': '_sites: [zh, commons]\n_files: [Gadget-a.js]\n',
			'dist/gadgets/a/Gadget-a.js': '(()=>{})();',
			'dist/global/zh/Common.js': 'zh();',
			'dist/global/commons/Common.js': 'cm();',
			'src/global/commons/Common.js': 'uncompiled();',
			'dist/groups/zh/sysop/Group-sysop.js': 'onlyZh();',
			'dist/groups/commons/staff/Group-staff.js': 'onlyCm();',
			'src/global/zh/GHIAHistory.json': '[]',
		};
		for (const [file, content] of Object.entries(files)) {
			const target = path.join(dir, file);
			await mkdir(path.dirname(target), { recursive: true });
			await writeFile(target, content);
		}
		await mkdir(path.join(dir, 'dist/widgets/zh'), { recursive: true });
		await mkdir(path.join(dir, 'dist/widgets/commons'), { recursive: true });
		await writeFile(path.join(dir, 'dist/widgets/zh/BatchEdit.wiki'), 'zh widget');
		await writeFile(path.join(dir, 'dist/widgets/commons/BatchEdit.wiki'), 'shared widget');
		await writeFile(path.join(dir, 'dist/widgets/zh/Not an output.wiki'), 'invalid title');
		await writeFile(path.join(dir, 'dist/widgets/zh/Old.wikitext'), 'obsolete extension');
		const pages = await collectInterfacePages(dir, interfaceSites, '');
		assert.equal(pages.length, 10);
		assert.deepEqual(await collectInterfacePages(dir, ['commons'], 'Widget:BatchEdit'), [
			{ site: 'commons', title: 'Widget:BatchEdit', text: 'shared widget' },
		]);
		await mkdir(path.join(dir, 'widgets/commons'), { recursive: true });
		await symlink('../zh/BatchEdit', path.join(dir, 'widgets/commons/BatchEdit'));
		assert.deepEqual(await findInterfaceWidgetSource(dir, { site: 'commons', title: 'Widget:BatchEdit' }, {
			tracked: new Set(['widgets/commons/BatchEdit', 'widgets/zh/BatchEdit/readme.wiki']), packageArtifacts: new Map(),
		}), { file: 'widgets/zh/BatchEdit', paths: ['widgets/commons/BatchEdit', 'widgets/zh/BatchEdit'] });
		assert.deepEqual(pages.filter(({ title }) => title === 'MediaWiki:Gadget-a.js').map(({ site }) => site), ['commons', 'zh']);
		assert.deepEqual(await collectInterfacePages(dir, ['commons'], 'Common.js'), [
			{ site: 'commons', title: 'MediaWiki:Common.js', text: 'cm();' },
		]);
		await assert.rejects(collectInterfacePages(dir, ['commons'], 'Gadget-data.json'), /没有找到/);
		await writeFile(path.join(dir, 'dist/global/zh/Common.js'), '');
		await assert.rejects(collectInterfacePages(dir, ['zh'], 'Common.js'), /没有找到/);
		assert.deepEqual(await collectInterfacePages(dir, ['zh'], 'Common.js', true), [
			{ site: 'zh', title: 'MediaWiki:Common.js', text: '' },
		]);
		// The shared collector must still reject collisions across artifact types.
		const duplicate = path.join(dir, 'dist/global/zh/Gadget-a.js');
		await writeFile(duplicate, 'duplicate();');
		await assert.rejects(collectInterfacePages(dir, ['zh'], 'Gadget-a.js'), /重复部署目标：zh\/MediaWiki:Gadget-a\.js/);
		await rm(duplicate);
		// File validation must fail even if a different specific page was requested.
		const invalidGroup = path.join(dir, 'dist/groups/zh/sysop/Invalid.js');
		await writeFile(invalidGroup, 'invalid();');
		await assert.rejects(collectInterfacePages(dir, ['zh'], 'Gadget-a.js'), /无法映射用户组文件/);
		await rm(invalidGroup);
		const duplicateGadget = path.join(dir, 'dist/gadgets/b/Gadget-a.js');
		await mkdir(path.dirname(duplicateGadget), { recursive: true });
		await writeFile(duplicateGadget, 'duplicate();');
		await assert.rejects(collectInterfacePages(dir, ['zh'], 'Widget:BatchEdit'), /重复小工具产物：Gadget-a\.js/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('interface fallback plans only changed pages and retains the reviewed base revision', () => {
	const page = { site: 'zh' as const, title: 'MediaWiki:Common.js', text: 'new();' };
	const current = {
		title: page.title,
		ns: 8,
		revisions: [{ revid: 17, slots: { main: { content: 'old();', contentmodel: 'javascript' } } }],
	};
	assert.deepEqual(planInterfaceEdit(page, current), { ...page, baseRevision: 17 });
	assert.equal(planInterfaceEdit({ ...page, text: 'old();' }, current), undefined);
	assert.deepEqual(planInterfaceEdit(page, { title: page.title, ns: 8, missing: true }), { ...page, baseRevision: null });
	assert.throws(() => planInterfaceEdit(page, { ...current, redirect: true }), /无法安全读取/);
	assert.throws(() => planInterfaceEdit(page, { ...current, revisions: [] }), /缺少当前版本/);
});

test('Gadgets-definition uses compact live option order and respects site overrides', async () => {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'interface-definition-'));
	try {
		const gadgets = path.join(dir, 'src', 'gadgets');
		const config = [
			'ResourceLoader: true', 'package: false', 'hidden: false', 'default: false', 'supportsUrlLoad: true',
			'skins: [vector-2022]', 'actions: [view]', 'categories: []', 'namespaces: [0]', 'contentModels: []',
			'type: general', 'rights: [autopatrol]', 'peers: []', 'dependencies: [mediawiki.util]',
			'_section: browsing', '_files: [Gadget-test.css, Gadget-test.js]',
		].join('\n');
		await mkdir(path.join(gadgets, 'test'), { recursive: true });
		await mkdir(path.join(gadgets, 'zhOnly'), { recursive: true });
		await writeFile(path.join(gadgets, 'Gadgets-definition-list.yaml'), '- name: browsing\n  gadgets: [test, zhOnly]\n');
		await writeFile(path.join(gadgets, 'test', 'definition.yaml'), `${config}\n_sites: [zh, commons]\n`);
		await writeFile(path.join(gadgets, 'zhOnly', 'definition.yaml'), `${config}\n_sites: [zh]\n`);
		await writeFile(path.join(gadgets, 'test', 'definition.commons.yaml'), 'default: true\ndependencies: []\n');
		assert.equal(await generateGadgetsDefinition(dir, 'commons'),
			'== browsing ==\n* test[ResourceLoader|default|skins=vector-2022|type=general|rights=autopatrol|actions=view|namespaces=0|supportsUrlLoad]|test.css|test.js\n');
		const options = 'ResourceLoader|skins=vector-2022|type=general|rights=autopatrol|dependencies=mediawiki.util|actions=view|namespaces=0|supportsUrlLoad';
		assert.equal(await generateGadgetsDefinition(dir, 'zh'),
			`== browsing ==\n* test[${options}]|test.css|test.js\n* zhOnly[${options}]|test.css|test.js\n`);
		await writeFile(path.join(gadgets, 'test', 'definition.commons.yaml'), 'unknownOption: true\n');
		await assert.rejects(generateGadgetsDefinition(dir, 'commons'), /不支持的选项/);
		for (const [override, error] of [
			['_files: [Gadget-other.js]', /站点覆盖配置无效/],
			['hidden: yes', /hidden 必须是布尔值/],
			['type: invalid', /type 无效/],
			['namespaces: ["1"]', /namespaces 列表无效/],
			['dependencies: ["x|y"]', /dependencies 列表无效/],
		] as const) {
			await writeFile(path.join(gadgets, 'test', 'definition.commons.yaml'), override);
			await assert.rejects(generateGadgetsDefinition(dir, 'commons'), error);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test('interface source lookup restricts source paths and preserves package precedence', () => {
	const page = { site: 'zh' as const, title: 'MediaWiki:Gadget-test.js' };
	const valid = 'src/global/zh/Gadget-test.js';
	const paths = ['src/global/commons/Gadget-test.js', 'src/groups/commons/Gadget-test.js',
		'src/gadgets/../Gadget-test.js', 'src/gadgets//Gadget-test.js', 'src/gadgets/./Gadget-test.js',
		'src/gadgets/valid/Other.js', 'src/gadgets/space name/Gadget-test.js'];
	const provenance = { tracked: new Set([...paths, valid]), packageArtifacts: new Map<string, string>() };
	assert.deepEqual(findInterfaceSource(page, undefined, provenance), { file: valid });
	assert.deepEqual(findInterfaceSource(page, undefined, { ...provenance, tracked: new Set(paths) }), {});
	assert.deepEqual(findInterfaceSource(page, undefined, {
		...provenance, packageArtifacts: new Map([ ['Gadget-test.js', 'packages/test'] ]),
	}), { pkg: 'packages/test' });
});

test('interface fallback skips only standalone _addText metadata changes', () => {
	const plan = (ext: string, model: string, text: string, oldText: string) => {
		const title = `MediaWiki:Common.${ext}`;
		return planInterfaceEdit({ site: 'zh', title, text }, {
			title, ns: 8, revisions: [{ revid: 23, slots: { main: { contentmodel: model, content: oldText } } }],
		});
	};

	assert.equal(plan('js', 'javascript', '/* _addText: 新说明 */\nrun();\n', '// _addText = 旧说明\nrun();\n'), undefined);
	assert.equal(plan('js', 'javascript', 'run();\n', '// _addText = 旧说明\r\nrun();\r\n'), undefined);
	assert.equal(plan('js', 'javascript', 'run();\n// _addText = 新说明\n', 'run();\n// _addText = 旧说明\n'), undefined);
	assert.equal(plan('css', 'css', '._addText { content: "新说明" }\na{color:red}\n', '._addText{content:"旧说明";}\na{color:red}\n'), undefined);
	assert.equal(plan('json', 'json', '{"settings":{"enabled":true}}', '{"_addText":"旧说明","settings":{"enabled":true}}'), undefined);

	const actual = '// _addText = 新说明\nrunNew();\n';
	assert.deepEqual(plan('js', 'javascript', actual, '// _addText = 旧说明\nrun();\n'),
		{ site: 'zh', title: 'MediaWiki:Common.js', text: actual, baseRevision: 23 });
	assert.ok(plan('js', 'javascript', 'const _addText = "new";', 'const _addText = "old";'));
	assert.ok(plan('js', 'javascript', 'const s = `正文\n// _addText = 真正的字符串变化`;', 'const s = `正文\n// _addText = 旧字符串`;'));
	assert.equal(plan('js', 'javascript', 'run();', 'run();\n// _addText = 旧说明\n'), undefined);
	assert.ok(plan('css', 'css', '._addText { content: "新"; color: red; }', '._addText { content: "旧"; color: blue; }'));
	assert.ok(plan('json', 'json', '{"_addText":"新","settings":{"_addText":"保留我"}}', '{"_addText":"旧","settings":{"_addText":"保留它"}}'));
	assert.ok(plan('json', 'json', '{"addText":"new"}', '{"addText":"old"}'));
});

test('interface fallback ignores the confirmed GHIA JS and CSS envelope only in comparisons', () => {
	const wrap = (metadata: string, body: string) => [
		'/**',
		' * -------------------------------------------------------------------------',
		" * !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!",
		' * -------------------------------------------------------------------------',
		' */',
		metadata,
		'',
		'/* <pre> */',
		'',
		body,
		'',
		'/* </pre> */',
	].join('\n');
	const attribution = "{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/global/zh/Common.js|user=[[U:Example]]|shortId=abc123|summary=It\\'s a test}}";
	const js = `var _addText = '${attribution}'; `;
	const css = `._addText { content: '${attribution.replace('Common.js', 'Common.css')}' } `;
	const check = (contentmodel: 'javascript' | 'css', text: string, content: string) => {
		const title = contentmodel === 'css' ? 'MediaWiki:Common.css' : 'MediaWiki:Common.js';
		return planInterfaceEdit({ site: 'zh', title, text }, {
			title, ns: 8, revisions: [{ revid: 42, slots: { main: { contentmodel, content } } }],
		});
	};

	assert.equal(check('javascript', '"use strict";run();', wrap(js, '"use strict";run(); ')), undefined);
	assert.equal(check('javascript', wrap(js.replace('abc123', 'def456'), 'run();'), wrap(js, 'run();')), undefined);
	assert.equal(check('css', 'a { color: red; }\n', wrap(css, 'a { color: red; } ')), undefined);
	assert.deepEqual(check('javascript', 'updated();', wrap(js, 'run();')),
		{ site: 'zh', title: 'MediaWiki:Common.js', text: 'updated();', baseRevision: 42 });
	assert.ok(check('css', 'a { color: blue; }', wrap(css, 'a { color: red; }')));
	assert.ok(check('javascript', 'run();', wrap("var _addText = 'runtime data'; ", 'run();')));
	assert.ok(check('javascript', 'run();', wrap(`${js } otherCode();`, 'run();')));
	assert.ok(check('javascript', 'run();', wrap(js, 'run();').replace('/* </pre> */', '')));
	assert.ok(check('javascript', 'run();', `${wrap(js, 'run();') }\notherCode();`));
	assert.ok(check('css', 'a{}', wrap(css.replace(' }', '; color: red }'), 'a{}')));
	assert.ok(check('javascript', 'run();', '/* <pre> */\nrun();\n/* </pre> */'));
});

test('Gadgets-definition ignores only the GHIA header, delimiter spaces and option ordering', () => {
	const body = '== browsing ==\n* Demo[ResourceLoader|type=general]|Demo.css|Demo.js\n';
	const commit = '1234567890abcdef1234567890abcdef12345678';
	const old = formatGadgetsDefinition(body.replace('Demo[ResourceLoader|type=general]|Demo.css|Demo.js', 'Demo [type=general | ResourceLoader] | Demo.css | Demo.js'), commit)
		.replace('** 部署：', '** 备用部署：')
		.replace(/ +$/m, '');
	const page = { site: 'zh' as const, title: 'MediaWiki:Gadgets-definition', text: formatGadgetsDefinition(body, 'a'.repeat(40)) };
	const current = { title: page.title, ns: 8, revisions: [{ revid: 17, slots: { main: { content: old, contentmodel: 'wikitext' } } }] };
	assert.equal(page.text.split('\n')[1], ` * ${'-'.repeat(73)} `);
	assert.equal(page.text.split('\n')[3], ` * ${'-'.repeat(73)}`);
	assert.match(page.text, /\*\* 部署：\[\[GHIA:/);
	assert.doesNotMatch(page.text, /备用部署/);
	assert.equal(planGadgetsDefinition(page, current), undefined);
	const updated = { ...page, text: page.text.replace('type=general', 'type=general|supportsUrlLoad') };
	assert.deepEqual(planGadgetsDefinition(updated, current), { ...updated, baseRevision: 17 });
	const renamed = { ...page, text: page.text.replace('* Demo[', '* Another[') };
	assert.deepEqual(planGadgetsDefinition(renamed, current), { ...renamed, baseRevision: 17 });
	const beforeRetirement = { ...current, revisions: [{ revid: 18, slots: { main: { content: `${old }* Retired[ResourceLoader]|Retired.js\n`, contentmodel: 'wikitext' } } }] };
	assert.deepEqual(planGadgetsDefinition(page, beforeRetirement), { ...page, baseRevision: 18 });
	assert.throws(() => planGadgetsDefinition({ ...page, text: formatGadgetsDefinition('== browsing ==', commit) }, current), /没有小工具条目/);
	assert.throws(() => planGadgetsDefinition({ ...page, text: `${page.text }* Demo[ResourceLoader]|Demo.js\n` }, current), /重复的条目/);
	assert.throws(() => planGadgetsDefinition(page, { title: page.title, ns: 8, missing: true }), /无法安全读取/);
});

test('resource writes preserve GHIA envelopes and match dbot JS and CSS formatting', () => {
	const commit = 'a'.repeat(40);
	const oldAttribution = '{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/gadgets/Example/Gadget-Example.js|user=OLD|longId=old}}';
	const banner = "/**\n * ----\n * !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n * ----\n */\n";
	const cases = [
		['js', 'javascript', `${banner}var _addText = '${oldAttribution}';\n\n/* <pre> */\nold();\n/* </pre> */`, 'newVersion();'],
		['css', 'css', `${banner}._addText { content: '${oldAttribution}' }\n\n/* <pre> */\na{}\n/* </pre> */`, 'a{color:red}'],
		['json', 'json', JSON.stringify({ _addText: oldAttribution, on: false }), '{"on":true}'],
	];
	for (const [ext, contentmodel, old, text] of cases) {
		const title = `MediaWiki:Gadget-Example.${ext}`;
		const current = (content: string) => ({ title, ns: 8, revisions: [{ revid: 22, slots: { main: { content: content.replace('Gadget-Example.js|user=OLD', `Gadget-Example.${ext}|user=OLD`), contentmodel } } }] });
		const change = { site: 'zh' as const, title, text, baseRevision: 22 };
		const planned = prepareInterfaceWrite(change, current(old), commit, sampleCommit(commit));
		assert.match(planned.text, new RegExp(`blob/${ext === 'json' ? commit : 'master'}/src/gadgets/Example/`));
		assert.doesNotMatch(planned.text, /user=OLD|longId=old/);
		assert.match(planned.text, /user=\[\[U:示例作者\]\]/);
		if (ext === 'js') {
			assert.match(planned.text, /summary=界管库部署\}\}'; \n/);
			assert.match(planned.text, /\nnewVersion\(\); \n/);
			assert.doesNotMatch(planned.text, /\|message=/);
		} else if (ext === 'css') {
			assert.ok(planned.text.endsWith('a{color:red} \n\n/* </pre> */'));
			assert.match(planned.text, /summary=界管库部署\}\}'; \} \n/);
			assert.doesNotMatch(planned.text, /\|message=/);
		} else {
			assert.match(planned.text, /summary=界管库部署\|message=界管库部署/);
		}
		assert.equal(planInterfaceEdit(change, current(planned.text)), undefined);
		if (ext !== 'json') {
			assert.ok(planned.text.startsWith(banner));
			assert.ok(planned.text.endsWith('/* </pre> */'));
		}
		if (ext !== 'json') {
			assert.deepEqual(prepareInterfaceWrite(change, current(text), commit, sampleCommit(commit)).text, change.text);
		}
		const packageSource = prepareInterfaceWrite(change, current(old), commit, sampleCommit(commit), {
			tracked: new Set(),
			packageArtifacts: new Map([ [`Gadget-Example.${ext}`, 'packages/Example'] ]),
		});
		assert.ok(packageSource.text.includes(ext === 'json' ? `tree/${commit}/packages/Example|` : 'tree/master/packages/Example|'));
		assert.doesNotMatch(packageSource.text, new RegExp(`blob/${commit}/src/gadgets/`));
		if (ext !== 'json') {
			assert.doesNotMatch(packageSource.text, /\|message=|\/src\/gadgets\//);
			assert.match(packageSource.text, new RegExp(`\\|longId=${commit}\\|`));
			assert.equal(planInterfaceEdit(change, current(packageSource.text)), undefined);
		}
		if (ext === 'css') {
			assert.match(packageSource.text, /\._addText \{ content: '\{\{GHIACode\|[^\n]+\}\}'; \}/);
		}
	}
});

test('Widget updates preserve contents and ignore only generated noinclude attribution', () => {
	const sha = 'a'.repeat(40);
	const title = 'Widget:BatchEdit';
	const text = '<noinclude>description</noinclude><includeonly><script>run();</script></includeonly>\n';
	const page = { site: 'commons' as const, title, text };
	const source = { title, ns: 274, revisions: [{ revid: 12, slots: { main: { contentmodel: 'wikitext', content: text } } }] };
	const plan = planInterfaceEdit(page, { title, ns: 274, missing: true });
	assert.ok(plan);
	const written = prepareInterfaceWrite(plan, undefined, sha, { ...sampleCommit(sha), dbotBody: 'First↩Second📧' }, undefined, 'widgets/zh/BatchEdit');
	assert.match(written.text, /\|body=<nowiki>First↩Second📧<\/nowiki>/u);
	assert.match(written.text, /^<noinclude>\{\{GHIACode\|page=GHIA:MoegirlPediaInterfaceCodes\/blob\/master\/widgets\/zh\/BatchEdit\|/);
	assert.match(written.text, /\ndescription<\/noinclude><includeonly><script>run\(\);<\/script><\/includeonly>$/);
	source.revisions[0].slots.main.content = written.text;
	assert.equal(planInterfaceEdit(page, source), undefined);
	assert.equal(planInterfaceEdit({ ...page, text: text.replace('run()', 'changed()') }, source)?.baseRevision, 12);
	assert.equal(planInterfaceEdit({ ...page, text: text.replace('description', 'new description') }, source)?.baseRevision, 12);
	assert.throws(() => planInterfaceEdit(page, { ...source, ns: 8 }), /无法安全读取/);
	assert.throws(() => planInterfaceEdit(page, { ...source, redirect: true }), /无法安全读取/);
});

test('definition dependencies include shared files once, in order, and reject unverified titles', () => {
	const body = '== browsing ==\n* A[ResourceLoader]|shared.css|A.js\n* B[ResourceLoader]|shared.css|B.json\n';
	assert.deepEqual(definitionResourceTitles(body), [
		'MediaWiki:Gadget-shared.css',
		'MediaWiki:Gadget-A.js',
		'MediaWiki:Gadget-B.json',
	]);
	assert.throws(() => definitionResourceTitles(body.replace('B.json', 'User:Outside.js')), /无法验证的资源/);
});

const jsonDeploymentWarning = "!!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!";
const jsonExampleTitle = 'MediaWiki:Gadget-Example.json';
const jsonExampleAttribution = '{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/gadgets/Example/Gadget-Example.json|longId=old}}';
const jsonRevision = (title: string, revid: number, content: string) => ({
	title, ns: 8, revisions: [{ revid, slots: { main: { content, contentmodel: 'json' } } }],
});

test('JSON deployment writes keep the standard warning without forcing warning-only revisions', () => {
	const existing = jsonRevision(jsonExampleTitle, 10, JSON.stringify({
		__WARNING__: jsonDeploymentWarning, _addText: jsonExampleAttribution, value: 1,
	}));
	const newTitle = 'MediaWiki:Gadget-New.json';
	const sha = 'd'.repeat(40);
	for (const { label, change, current, expectedBody, expectedAttribution, sameBody, existingRevision } of [
		{
			label: 'update an already deployed JSON resource',
			change: { site: 'commons', title: jsonExampleTitle, text: '{"value":2}', baseRevision: 10 },
			current: existing,
			expectedBody: { value: 2 },
			expectedAttribution: new RegExp(`longId=${sha}`),
			sameBody: '{"value":1}',
			existingRevision: existing,
		},
		{
			label: 'create a JSON resource',
			change: { site: 'zh', title: newTitle, text: '{"data":true}', baseRevision: null },
			current: undefined,
			expectedBody: { data: true },
			expectedAttribution: /user=\[\[U:示例作者\]\]/,
			sameBody: '{"data":true}',
			existingRevision: undefined,
		},
	] as const) {
		const output = prepareInterfaceWrite(change, current, sha, sampleCommit(sha));
		const { __WARNING__, _addText, ...body } = JSON.parse(output.text) as Record<string, unknown>;
		assert.deepEqual(body, expectedBody, label);
		assert.equal(__WARNING__, jsonDeploymentWarning, label);
		assert.ok(typeof _addText === 'string', label);
		assert.match(_addText, expectedAttribution, label);
		assert.equal(planInterfaceEdit({ ...change, text: sameBody },
			existingRevision ?? jsonRevision(change.title, 74, output.text)), undefined, label);
	}
});

test('JSON deployment does not mistake unverified or nested warnings for deployment metadata', () => {
	const sha = 'd'.repeat(40);
	const raw = { site: 'commons' as const, title: jsonExampleTitle, text: '{"value":1}' };
	const current = (fields: Record<string, unknown>) => jsonRevision(raw.title, 10, JSON.stringify(fields));
	for (const fields of [
		{ __WARNING__: jsonDeploymentWarning, _addText: 'ordinary documentation', value: 1 },
		{ __WARNING__: 'custom', _addText: jsonExampleAttribution, value: 1 },
		{ _addText: jsonExampleAttribution, value: 1, nested: { __WARNING__: jsonDeploymentWarning } },
	]) {
		assert.ok(planInterfaceEdit(raw, current(fields)), JSON.stringify(fields));
	}
	const deployed = current({ __WARNING__: jsonDeploymentWarning, _addText: jsonExampleAttribution, value: 1 });
	assert.throws(() => prepareInterfaceWrite({ ...raw, baseRevision: 10, text: '{"value":2,"__WARNING__":"custom"}' },
		deployed,
		sha,
		sampleCommit(sha)), /自定义/);
});

test('marking retired GHIA code changes only metadata and never resets a valid timer', () => {
	const legacy = '{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/gadgets/Example/Gadget-Example.js|longId=old}}';
	const header = "/**\n * ----\n * !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n * ----\n */\n";
	const run = (ext: string, content: string, date: string) => {
		const title = `MediaWiki:Gadget-Example.${ext}`;
		return planInterfaceUnused('zh', title, {
			title, ns: 8, revisions: [{ revid: 73, slots: { main: { content, contentmodel: ext === 'js' ? 'javascript' : ext } } }],
		}, date);
	};
	const utc = formatInterfaceUnusedAt(new Date('2026-12-05T05:00:01Z'));
	assert.equal(utc, '20261205050001');
	const js = `${header}var _addText = '${legacy}';\n\n/* <pre> */\nrun();\n/* </pre> */`;
	const css = `${header}._addText { content: '${legacy}' }\n\n/* <pre> */\na{}\n/* </pre> */`;
	for (const [model, src] of [ ['js', js], ['css', css] ]) {
		const marked = run(model, src, utc);
		assert.equal(marked?.text, src.replace(legacy, legacy.replace('}}', `|unusedAt=${utc}}}`)));
		assert.equal(marked.baseRevision, 73);
		assert.equal(run(model, marked.text, '20261205060000'), undefined);
	}
	const j = run('json', JSON.stringify({ _addText: legacy, more: [1, 2] }), utc);
	const data = JSON.parse(j?.text ?? '') as { _addText: string; more: number[] };
	assert.deepEqual(data.more, [1, 2]);
	assert.match(data._addText, /\|unusedAt=20261205050001}}$/);
	assert.throws(() => run('js', js, '20260230060000'), /安全生成/);
	assert.throws(() => run('js', js.replace('}}', '|unusedAt=bad}}'), utc), /拒绝覆盖/);
	assert.throws(() => run('js', 'run();', utc), /没有可识别/);
});

test('retired candidates must be in an interface source path and respect the site', () => {
	assert.equal(retiredInterfaceTitle('src/gadgets/Example/Gadget-Example.js', 'commons'), 'MediaWiki:Gadget-Example.js');
	assert.equal(retiredInterfaceTitle('src/global/zh/Common.js', 'commons'), undefined);
	assert.equal(retiredInterfaceTitle('src/groups/commons/sysop/Group-sysop.css', 'commons'), 'MediaWiki:Group-sysop.css');
	assert.equal(retiredInterfaceTitle('src/gadgets/Example/.hidden.js', 'zh'), undefined);
	assert.equal(retiredInterfaceTitle('src/docs/ordinary.json', 'zh'), undefined);
	const title = 'MediaWiki:Gadget-Example.json';
	assert.equal(readGhiaOriginalPath(title, {
		title, ns: 8, revisions: [{ revid: 2, slots: { main: { contentmodel: 'json', content: '{"_addText":"{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/gadgets/Example/Gadget-Example.json|longId=old}}"}' } } }],
	}), 'src/gadgets/Example/Gadget-Example.json');
});

test('reactivating a GHIA resource removes only top-level unusedAt, even with an unchanged or empty build', () => {
	const suffix = '|unusedAt=20261205050001';
	const body = '|body=<nowiki>|unusedAt=do-not-touch</nowiki>';
	const metadata = `{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/gadgets/Test/Gadget-Test.js${suffix}|summary=keep${body}}}`;
	const warning = "/**\n * ----\n * !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n * ----\n */\n";
	const code = 'run();';
	const wrap = (value: string) => `${warning}var _addText = "${value}";\n/* <pre> */\n${code}\n/* </pre> */`;
	const title = 'MediaWiki:Gadget-Test.js';
	const current = (text: string) => ({ title, ns: 8, revisions: [{ revid: 2, slots: { main: { content: text, contentmodel: 'javascript' } } }] });
	for (const text of [code, '']) {
		const page = { site: 'zh' as const, title, text };
		const plan = planInterfaceEdit(page, current(wrap(metadata)));
		assert.equal(plan?.reactivation, true);
		assert.equal(plan.text, wrap(metadata.replace(suffix, '')));
		assert.equal(plan.baseRevision, 2);
		assert.equal(planInterfaceEdit(page, current(plan.text)), undefined);
	}
	const jsonTitle = 'MediaWiki:Gadget-Test.json';
	const json = { ...current(''), title: jsonTitle, revisions: [
		{ revid: 2, slots: { main: { contentmodel: 'json', content: JSON.stringify({ _addText: metadata, data: { unchanged: true } }) } } },
	] };
	const plan = planInterfaceEdit({ site: 'zh', title: jsonTitle, text: '{"data":{"unchanged":true}}' }, json);
	assert.ok(plan?.reactivation);
	assert.deepEqual(JSON.parse(plan.text), { _addText: metadata.replace(suffix, ''), data: { unchanged: true } });
});

test('interface comparison follows MediaWiki Unicode normalization for any resource title', () => {
	assert.equal(normalizeInterfaceEditText('\u0001\u000b\uffff\uf900\t\r\ne\u0301①'), '\ufffd\ufffd\ufffd豈\t\r\né①');
	const records = [
		{ ext: 'js', model: 'javascript', proposed: 'run("\u0001", "[\uf900]");', stored: 'run("\ufffd", "[豈]");' },
		{ ext: 'css', model: 'css', proposed: '.x{content:"e\u0301";}', stored: '.x{content:"é";}' },
		{ ext: 'json', model: 'json', proposed: '{"value":"\uf900"}', stored: '{"value":"豈"}' },
	];
	for (const { ext, model, proposed, stored } of records) {
		const title = `MediaWiki:Gadget-Another.${ext}`;
		const page = { site: 'commons' as const, title, text: proposed };
		const get = (content: string) => ({ title, ns: 8, revisions: [{ revid: 4, slots: { main: { content, contentmodel: model } } }] });
		assert.equal(planInterfaceEdit(page, get(stored)), undefined);
		assert.equal(planInterfaceEdit(page, get(proposed)), undefined);
		assert.ok(planInterfaceEdit(page, get(stored.replaceAll('value', 'other').replaceAll('run', 'stop').replaceAll('.x', '.y'))));
	}
	const gadget = { site: 'zh' as const, title: 'MediaWiki:Gadget-Wrapped.js', text: 'run("\u0001", "\uf900");' };
	const sha = '3'.repeat(40);
	const deployed = prepareInterfaceWrite({ ...gadget, baseRevision: null }, undefined, sha, sampleCommit(sha));
	const current = (content: string) => ({ title: gadget.title, ns: 8, revisions: [{ revid: 8, slots: { main: { content, contentmodel: 'javascript' } } }] });
	const actual = normalizeInterfaceEditText(deployed.text);
	assert.equal(planInterfaceEdit(gadget, current(actual)), undefined);
	const marked = planInterfaceUnused(gadget.site, gadget.title, current(actual), '20261205050001');
	assert.ok(marked);
	assert.equal(planInterfaceEdit(gadget, current(marked.text))?.reactivation, true);
	const title = 'MediaWiki:Gadget-UseLiteralEscape.js';
	const stored = { title, ns: 8, revisions: [{ revid: 8, slots: { main: { content: 'run("�");', contentmodel: 'javascript' } } }] };
	assert.ok(planInterfaceEdit({ site: 'zh', title, text: 'run("\\u0001");' }, stored));
});

test('Widget retirement only adds metadata and a restored Widget clears its timer', () => {
	const title = 'Widget:TracklistSongLengthCalc';
	const at = '20261216045137';
	const attribution = '{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/widgets/zh/TracklistSongLengthCalc|longId=101767f005dba1a7e5f85e8e32662a2c040ac790|body=<nowiki>keep |unusedAt=example and }}</nowiki>}}';
	const content = `<noinclude>${attribution}\r\nDocumentation</noinclude>\r\n<includeonly>Contents</includeonly>`;
	const current = (source: string) => ({
		title, ns: 274, revisions: [{ revid: 8813848, slots: { main: { contentmodel: 'wikitext', content: source } } }],
	});
	const marked = planInterfaceUnused('zh', title, current(content), at);
	assert.equal(marked?.baseRevision, 8813848);
	assert.equal(marked.text, content.replace('</nowiki>}}', `</nowiki>|unusedAt=${at}}}`));
	assert.equal(planInterfaceUnused('zh', title, current(marked.text), '20261217045137'), undefined);
	assert.equal(readGhiaOriginalPath(title, current(marked.text)), 'widgets/zh/TracklistSongLengthCalc');
	const page = { site: 'zh' as const, title, text: '<noinclude>Documentation</noinclude>\n<includeonly>Contents</includeonly>' };
	const restored = planInterfaceEdit(page, current(marked.text));
	assert.ok(restored?.reactivation);
	assert.equal(restored.text, content);
	assert.equal(planInterfaceEdit(page, current(content)), undefined);
	assert.throws(() => planInterfaceUnused('zh', title, current('ordinary wiki content'), at), /没有可识别/);
	assert.throws(() => planInterfaceUnused('zh', title, { ...current(content), redirect: true }, at), /没有可识别/);
	assert.equal(retiredInterfaceTitle('widgets/zh/TracklistSongLengthCalc/readme.wiki', 'zh'), title);
	assert.equal(retiredInterfaceTitle('widgets/zh/TracklistSongLengthCalc/script.js', 'commons'), undefined);
	assert.equal(retiredInterfaceTitle('widgets/commons/TracklistSongLengthCalc', 'commons'), title);
});
