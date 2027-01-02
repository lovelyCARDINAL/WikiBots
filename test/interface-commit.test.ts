import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createInterfaceCommitReader, formatDbotCommitBody, formatInterfaceConfigurationSummary, formatInterfaceEditSummary, interfaceCommitFromGit, parseInterfaceMailmap } from '../tasks/moegirl/lib/interface-commit.ts';
import { prepareInterfaceWrite } from '../tasks/moegirl/lib/interface-deploy.ts';
import { definitionChangePaths, formatGadgetsDefinition } from '../tasks/moegirl/lib/interface-gadgets-definition.ts';

test('GHIA attribution matches raw author and co-author emails against the same wiki mailmap', () => {
	const map = parseInterfaceMailmap('# wiki mailmap\n作者 <First@example.test>\n作者 <alt@example.test>\n共同作者 <co@example.test>\n');
	const sha = 'a'.repeat(40);
	const commit = interfaceCommitFromGit([sha, 'Different Display Name', 'FIRST@EXAMPLE.TEST', 'fix: 示例',
		'Keep details | <tag> and private@example.test\n\nCo-authored-by: C <co@example.test>',
		'Alias <alt@example.test>\nC <CO@example.test>\ngithub-actions[bot] <bot@example.test>'].join('\0'), map);
	assert.ok(commit);
	assert.throws(() => interfaceCommitFromGit([sha, 'Unmapped', 'private@example.test', 'fix: example'].join('\0'), map),
		(error: Error) => /主作者.*mailmap/.test(error.message) && !error.message.includes('private@example.test'));
	assert.equal(commit.author, '[[U:作者]]');
	assert.deepEqual(commit.coAuthors, ['[[U:共同作者]]', 'GH:github-actions[bot]']);
	assert.equal(commit.body, 'Keep details &#124; &#60;tag&#62; and &#91;email&#93;');
	assert.equal(formatInterfaceEditSummary(commit), `代码变动：[[GHIA: MoegirlPediaInterfaceCodes/commit/${sha}|aaaaaaaa - fix: 示例]] by [[U:作者]], co-authored-by: [[U:共同作者]],GH:github-actions[bot]`);
	assert.equal(formatInterfaceConfigurationSummary([commit]), '配置变动，请查看页面页顶说明（由 [[U:作者]]、[[U:共同作者]]、GH:github-actions[bot] 作出）');
	const definition = '== Demo ==\n* Demo[ResourceLoader]|Demo.js\n';
	assert.match(formatGadgetsDefinition(definition, sha, [commit]), /\*\* \[\[GHIA:.*fix: 示例\]\] by \[\[U:作者\]\], co-authored-by: \[\[U:共同作者\]\],GH:github-actions\[bot\]/);
	const updatedDefinition = '== Demo ==\n* Demo[ResourceLoader|supportsUrlLoad]|Demo.js\n';
	assert.deepEqual(definitionChangePaths(definition, updatedDefinition, 'commons'), [
		['src/gadgets/Demo/definition.yaml', 'src/gadgets/Demo/definition.commons.yaml'],
	]);
	assert.deepEqual(definitionChangePaths(`${definition }* Retired[ResourceLoader]|Retired.js\n`, definition, 'commons'), [
		['src/gadgets/Retired/definition.yaml', 'src/gadgets/Retired/definition.commons.yaml'],
		['src/gadgets/Gadgets-definition-list.yaml'],
	]);
	const newCode = prepareInterfaceWrite({ site: 'zh', title: 'MediaWiki:Gadget-Demo.js', text: 'run();', baseRevision: null }, undefined, 'b'.repeat(40), commit);
	assert.match(newCode.text, /user=\[\[U:作者\]\]\|co-authors=\[\[U:共同作者\]\]、GH:github-actions\[bot\]/);
	assert.match(newCode.text, /longId=a{40}\|shortId=aaaaaaaa\|summary=fix: 示例/);
	assert.match(newCode.text, /\/\* <pre> \*\/\n\nrun\(\); \n\n\/\* <\/pre> \*\//);
	assert.match(newCode.text, /private📧example\.test↩↩Co-authored-by: C <co📧example\.test>/);
	assert.doesNotMatch(newCode.text, /@example\.test/);
});

test('dbot attribution preserves line breaks and replaces @ in both bot and ordinary trailers', () => {
	const trailer = 'Co-authored-by: github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>';
	assert.equal(formatDbotCommitBody(trailer), trailer.replace('@', '📧'));
	assert.equal(formatDbotCommitBody("first\nthis gadget's code\n\nlast"), 'first↩this gadget✌s code↩↩last');
	assert.equal(formatDbotCommitBody('Co-authored-by: Example <private@example.test>'), 'Co-authored-by: Example <private📧example.test>');
	assert.equal(formatDbotCommitBody('</nowiki>{{Example}}</noinclude>'), '＜/nowiki＞{{Example}}＜/noinclude＞');
	assert.equal(formatDbotCommitBody('字'.repeat(500)), '字'.repeat(500));
	assert.equal(formatDbotCommitBody('字'.repeat(501)), `${'字'.repeat(500)}[...&#93;`);
});

test('dbot uses the first 73 subject characters in attribution and the edit summary', () => {
	const sha = '32234c9dfc0522479749be1bdeb1823162be5664';
	const email = 'author@example.test';
	const map = new Map([ [email, 'SaoMikoto'] ]);
	const read = (subject: string) => {
		const commit = interfaceCommitFromGit([sha, 'Author', email, subject].join('\0'), map);
		assert.ok(commit);
		return commit;
	};
	const hotCat = read('fix(Package/HotCat): match batch results by title and preserve protected category examples (#1330)');
	const expected = 'fix(Package/HotCat): match batch results by title and preserve protected &#91;...&#93;';
	assert.equal(hotCat.subject, expected);
	assert.equal(formatInterfaceEditSummary(hotCat), `代码变动：[[GHIA: MoegirlPediaInterfaceCodes/commit/${sha}|32234c9d - ${expected}]] by [[U:SaoMikoto]]`);
	const output = prepareInterfaceWrite({ site: 'zh', title: 'MediaWiki:Gadget-HotCat.js', text: 'run();', baseRevision: null }, undefined, sha, hotCat);
	assert.ok(output.text.includes(`|summary=${expected}}}`));

	const widget = read('feat(Widget/Tabs): 新增 Tabs Widget（配合 Module:Tabs 实现首屏无 JS 排版与按需加载） (#1283)');
	assert.equal(widget.subject, 'feat(Widget/Tabs): 新增 Tabs Widget（配合 Module:Tabs 实现首屏无 JS 排版与按需加载） (#1283&#91;...&#93;');
	assert.equal(read('字'.repeat(73)).subject, '字'.repeat(73));
	assert.equal(read(`${'字'.repeat(72)}|尾`).subject, `${'字'.repeat(72)}&#124;&#91;...&#93;`);
	assert.ok(Buffer.byteLength(formatInterfaceEditSummary(read('&'.repeat(74)))) <= 500);
});

test('GHIA body keeps 500 characters before escaping and adds the dbot truncation marker', () => {
	const sha = 'a'.repeat(40);
	const email = 'author@example.test';
	const format = (body: string) => interfaceCommitFromGit(
		[sha, 'Author', email, 'fix: example', body].join('\0'),
		new Map([ [email, '作者'] ]),
	)?.body;
	const prefix = `${'字'.repeat(497)}\n|😀`;
	const escaped = `${'字'.repeat(497)}↩&#124;😀`;

	assert.equal(format(prefix), escaped);
	assert.equal(format(`${prefix}尾`), `${escaped}[...&#93;`);
});

test('GitHub service accounts can use their own bot login when absent from mailmap', () => {
	const sha = 'a'.repeat(40);
	const raw = (name: string, email: string) => [sha, name, email, 'chore: update dependency'].join('\0');
	const botEmail = '123+dependabot[bot]@users.noreply.github.com';
	const bot = interfaceCommitFromGit(raw('dependabot[bot]', botEmail), new Map());
	assert.equal(bot?.author, 'dependabot[bot]');
	assert.ok(bot && formatInterfaceEditSummary(bot).endsWith(' by dependabot[bot]'));
	const actions = 'github-actions[bot]@users.noreply.github.com';
	assert.equal(interfaceCommitFromGit(raw('github-actions[bot]', actions), new Map())?.author, 'github-actions[bot]');
	assert.equal(interfaceCommitFromGit(raw('dependabot[bot]', botEmail), new Map([ [botEmail, '依赖更新机器人'] ]))?.author, '[[U:依赖更新机器人]]');
	assert.throws(() => interfaceCommitFromGit(raw('dependabot[bot]', 'author@example.test'), new Map()), /主作者.*mailmap/);
	assert.throws(() => interfaceCommitFromGit(raw('someone-else[bot]', botEmail), new Map()), /主作者.*mailmap/);
	assert.throws(() => interfaceCommitFromGit(raw('person', '123+person@users.noreply.github.com'), new Map()), /主作者.*mailmap/);
});

test('GHIA source attribution is pinned and does not use an unrelated HEAD commit', async () => {
	const repo = await mkdtemp(path.join(os.tmpdir(), 'interface-commit-'));
	try {
		const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
		git('init', '-q');
		git('config', 'user.name', 'Git Name');
		git('config', 'user.email', 'source@example.test');
		await writeFile(path.join(repo, '.mailmap'), '萌百名 <source@example.test>\n');
		await writeFile(path.join(repo, 'source.js'), 'old();');
		git('add', '.');
		git('commit', '-qm', 'fix: source change');
		const source = git('rev-parse', 'HEAD');
		await writeFile(path.join(repo, 'other.md'), 'unrelated');
		git('add', '.');
		git('commit', '-qm', 'docs: unrelated');
		const snapshot = git('rev-parse', 'HEAD');
		const read = await createInterfaceCommitReader(repo, snapshot);
		assert.equal((await read(['source.js']))?.sha, source);
		assert.equal((await read(['source.js']))?.author, '[[U:萌百名]]');
		assert.equal(await read(['missing.js']), undefined);
	} finally {
		await rm(repo, { recursive: true, force: true });
	}
});
