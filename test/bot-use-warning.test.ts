import assert from 'node:assert/strict';
import { test } from 'node:test';
import { API } from 'typescript-ast/sync';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import excludedPages from '../data/moegirl/bot-use-warning-exclude.json' with { type: 'json' };
import { scanBotDependencySource, scanMoegirlDependencyRoles, type WarningRole } from '../tasks/moegirl/lib/bot-use-warning-scan.ts';
import { buildWarningNotice, dependencyExclusion, dependencyQueries, getWarningBotAccounts, planWarningEdits, updateWarningText } from '../tasks/moegirl/lib/bot-use-warning.ts';
import { syncBotUseWarning } from '../tasks/moegirl/report-bot-use-warning.ts';

test('Dependency references retain titles and numeric IDs and de-duplicate each list', () => {
	assert.deepEqual(dependencyQueries(['Template:Ruby', '420215', 'Template:Ruby', '420215', 'Category:急需改进']), [
		{ titles: ['Template:Ruby', 'Category:急需改进'] }, { pageids: ['420215'] },
	]);
});

test('Automatic dependency scan reads source references but leaves page exclusions to configuration', () => {
	using api = new API();
	using lease = api.createSourceFile('sample.ts', [
		'// Template:Comment only',
		'const pageids = { template: ["420215", 582333] };',
		'api.post({action: "query", titles: "Module:Nav"});',
		'api.post({action: "edit", pageid: "540000", text: "{{Warn navbox|page=Sample}}"});',
		'api.post({titles: "User:星海子/BotConfig/task.json"});',
		'api.post({titles: "萌娘百科:受损文件详细信息"});',
		'api.post({cmtitle: "Category:急需改进"});',
		'const navbox = /^Template:(?:Navbox(?:_with_columns)?|欢迎[编編]辑)$/iu;',
		'page.querySelector("template#Template:Hlist, magic-word#invoke[module=Module:Nav]");',
		'const wikitext = "{{#invoke:UserGroup|main}}{{subst:User:星海子/月报}}";',
	].join('\n'));
	const { sourceFile: source } = lease;
	assert.deepEqual(scanBotDependencySource(source).sort(), [
		'420215', '582333', 'Category:急需改进', 'Module:Nav', 'Module:UserGroup', 'Template:Hlist',
		'Template:Navbox', 'Template:Navbox with columns', 'Template:Warn navbox',
		'Template:欢迎编辑', 'Template:欢迎編辑', 'User:星海子/月报',
		'User:星海子/BotConfig/task.json', '萌娘百科:受损文件详细信息',
	].sort());
});

test('Dependency scan respects site-specific JSDoc annotations and template literals', () => {
	using api = new API();
	// eslint-disable-next-line no-template-curly-in-string -- literal interpolation in the parsed TypeScript fixture
	const expression = '${name}';
	using lease = api.createSourceFile('site.ts', [
		'/** @wikiSite cm */',
		'function cmOnly() { return "Template:Commons only"; }',
		'/** @wikiSite zh */',
		'function zhOnly() { return `Template:Chinese only`; }',
		`const title = \`Template:${expression}\`;`,
		`const text = \`{{Example|name=${expression}}}\`;`,
	].join('\n'));
	assert.deepEqual(scanBotDependencySource(lease.sourceFile, 'zh').sort(), ['Template:Chinese only', 'Template:Example']);
	assert.deepEqual(scanBotDependencySource(lease.sourceFile, 'cm').sort(), ['Template:Commons only', 'Template:Example']);
});

test('Exclusion prefixes cover a whole namespace or one user’s subpages', () => {
	const excluded = dependencyExclusion({
		pages: ['420215', 'MediaWiki:Gadgets-definition'],
		prefixes: ['Category:', 'User:星海子/'],
	});
	for (const page of ['420215', 'MediaWiki:Gadgets-definition', '分类:已重定向的分类', 'User:星海子/BotMessages/FileName']) {
		assert.ok(excluded(page), page);
	}
	assert.ok(!excluded('Template:Navbox'));
	assert.ok(!excluded('User:另一个用户/页面'));
});

const owned = new Set(getWarningBotAccounts().values());
const admin = 'User:星海-adminbot';
const ordinary = 'User:机娘星海酱';
const iface = 'User:星海-interfacebot';
const foreign = '[[User:OtherBot|其他，名字]]';
const ruby = { pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' };
const rubyDoc = { ...ruby, pageid: 11, title: `${ruby.title}/doc` };
const warning = (names: string) => `{{Bot use warning|bots=${names}}}`;
const revision = (page: object, content: string) => ({ ...page, revisions: [{ revid: 123, slots: { main: { content } } }] });

test('Repository scan attributes direct dependencies and shared helpers to the right logins', () => {
	const roles = scanMoegirlDependencyRoles(process.cwd(), excludedPages.sourcePaths);
	for (const [name, expected] of [
		['Template:Ruby', ['abot'] ], ['Template:Navbox with columns', ['ibot'] ],
		['Template:Bots', ['abot', 'bot'] ], ['Template:NoteTA', ['abot'] ],
		['Template:欢迎编辑/有填写改进方向', ['abot'] ],
		['420215', ['abot'] ], ['Template:Furigana', ['abot'] ], ['Template:MultiAnchor', ['abot'] ],
		['Template:Missing message', ['abot'] ], ['Module:Nav', ['ibot'] ], ['Template:GHIACode', ['ibot'] ], ['Template:GHIAGadgetsDefinition', ['ibot'] ],
	] as const) {
		assert.deepEqual([...roles.get(name) ?? []].sort(), expected, name);
	}
	assert.ok(!roles.has('Template:Bot use warning'));
	assert.ok(!roles.has('Template:信息栏2.0'));
	assert.deepEqual([...roles.get('Template:萌点') ?? []], ['bot']);
	for (const title of ['Template:作品', 'Template:作品相关文件', 'Template:作品相關文件', 'Template:虚拟角色/作']) {
		assert.ok(!roles.has(title), title);
	}
});

test('Warning sync adds missing owned accounts and drops stale ones without changing other accounts or parameters', () => {
	const source = `{{Bot use warning |bot=${foreign}、{{User|星海-interfacebot}}、星海-adminbot|text=保留}}\n正文`;
	const result = updateWarningText(source, new Set([admin, ordinary]), owned);
	assert.equal(result.text, `{{Bot use warning |bot=${foreign}、星海-adminbot、[[User:机娘星海酱|机娘星海酱]]|text=保留}}\n正文`);
	assert.deepEqual(updateWarningText(result.text, new Set([admin, ordinary]), owned), result);
	const noOwned = warning(foreign);
	assert.deepEqual(updateWarningText(noOwned, new Set(), owned), { text: noOwned });
	assert.deepEqual(updateWarningText(warning('[[User:星海-interfacebot]]'), new Set(), owned), { text: warning('') });
});

test('Warning sync does not reinterpret display names, annotations, duplicate parameters, or third-party markup', () => {
	const misleading = warning('[[User:OtherBot|星海-adminbot]]');
	assert.equal(updateWarningText(misleading, new Set([admin]), owned).text,
		warning('[[User:OtherBot|星海-adminbot]]、[[User:星海-adminbot|星海-adminbot]]'));
	for (const source of [
		warning('[[User:星海-adminbot]]。请先通知操作者。'),
		'{{Bot use warning|bot=cewbot|bots=星海-adminbot}}',
		'{{Bot use warning|[[User:星海-adminbot]]}}',
		'{{Bot use warning|1=|bot=星海-adminbot}}',
		`${warning('星海-adminbot')}\n${warning('cewbot')}`,
	]) {
		assert.deepEqual(updateWarningText(source, new Set([iface]), owned), { text: source, blocked: true });
	}
	assert.throws(() => updateWarningText('', new Set(['User:OtherBot']), owned), /不受管理/u);
});

test('Warning sync preserves account parameter margins and adds accounts in a stable order', () => {
	const source = '{{Bot use warning\n|bots=\n  星海-interfacebot  \n|text=保留\n}}';
	const accountList = '[[User:星海-adminbot|星海-adminbot]]、[[User:机娘星海酱|机娘星海酱]]';
	for (const desired of [new Set([ordinary, admin]), new Set([admin, ordinary])]) {
		assert.equal(updateWarningText(source, desired, owned).text,
			`{{Bot use warning\n|bots=\n  ${accountList}  \n|text=保留\n}}`);
		assert.equal(updateWarningText('{{Bot use warning\n|bots=\n|text=保留\n}}', desired, owned).text,
			`{{Bot use warning\n|bots=${accountList}\n|text=保留\n}}`);
		assert.equal(updateWarningText('{{Bot use warning}}', desired, owned).text, warning(accountList));
	}
	assert.equal(updateWarningText('{{Bot use warning\n|bots=星海-interfacebot\n|text=保留\n}}', new Set(), owned).text,
		'{{Bot use warning\n|bots=\n|text=保留\n}}');
});

test('A missing warning is only reported; an existing warning may receive its first account list', () => {
	const source = '{{High-risk|55000+}}\n{{TemplateStyles|example.css}}\n{{Lua|Ruby}}\n== 用法 ==';
	assert.deepEqual(updateWarningText(source, new Set([admin]), owned), { text: source, blocked: true });
	assert.equal(updateWarningText('{{Bot use warning|text=保留}}', new Set([admin]), owned).text,
		'{{Bot use warning|text=保留|bots=[[User:星海-adminbot|星海-adminbot]]}}');
});

test('Only the exact cewbot account is removed, and the warning itself stays in place', () => {
	const source = warning(`[[User:Cewbot|旧机器人]]、[[User:Cewbot2|cewbot]]、${foreign}`);
	assert.equal(updateWarningText(source, new Set([admin]), owned).text,
		warning(`[[User:Cewbot2|cewbot]]、${foreign}、[[User:星海-adminbot|星海-adminbot]]`));
	assert.equal(updateWarningText(warning('{{User|cewbot}}'), new Set(), owned).text, warning(''));
	assert.equal(updateWarningText(warning('cewbot'), new Set([admin]), owned).text, warning('[[User:星海-adminbot|星海-adminbot]]'));
});

function mockApi(
	respond: (params: MwApiParams) => unknown,
	edit?: (params: MwApiParams, options?: Parameters<MediaWikiApi['postWithToken']>[2]) => unknown,
): MediaWikiApi {
	return {
		post: (params: MwApiParams) => Promise.resolve({ data: respond(params) }),
		postWithToken: (_token: string, params: MwApiParams, options?: Parameters<MediaWikiApi['postWithToken']>[2]) => Promise.resolve({ data: edit?.(params, options) ?? { edit: { result: 'Success' } } }),
	} as unknown as MediaWikiApi;
}

test('The plan unions bot roles across title redirects and IDs, honors exclusions, and targets existing docs', async () => {
	const missingIds = Array.from({ length: 500 }, (_, i) => String(i + 1000));
	const batches: unknown[] = [];
	const api = mockApi((p) => {
		if (p.pageids) {
			assert.equal(p.redirects, false);
			batches.push(p.pageids);
			if (batches.length === 1) {
				return { query: { pages: missingIds.map((id) => ({ pageid: Number(id), missing: true })) } };
			}
			return { query: { pages: [{ ...ruby, pageid: 99, title: 'Template:Old' }] } };
		}
		if (p.prop === 'info') {
			assert.deepEqual(p.titles, ['Template:Furigana', 'Template:Old']);
			return { query: { pages: [ruby], redirects: ['Template:Furigana', 'Template:Old'].map((from) => ({ from, to: ruby.title })) } };
		}
		assert.equal(p.redirects, undefined);
		return { query: { pages: [revision(ruby, '<noinclude>{{doc}}</noinclude>'), revision(rubyDoc, warning(`${foreign}、星海-interfacebot`))] } };
	});
	const references = new Map<string, Set<WarningRole>>([
		['Template:Furigana', new Set(['abot'])], ['Template:Nobots', new Set(['sbot'])],
	]);
	for (const id of missingIds) {
		references.set(id, new Set(['abot']));
	}
	references.set('99', new Set(['bot']));
	const { edits, blocked } = await planWarningEdits(api, references, excludedPages);
	assert.deepEqual(batches, [missingIds, ['99'] ]);
	assert.deepEqual(blocked, []);
	assert.equal(edits[0]?.page.title, rubyDoc.title);
	assert.equal(edits[0]?.text, warning(`${foreign}、[[User:星海-adminbot|星海-adminbot]]、[[User:机娘星海酱|机娘星海酱]]`));
});

test('Inline warnings can be synced only after checking the independent doc', async () => {
	const references = new Map([ [ruby.title, new Set<WarningRole>(['abot'])] ]);
	for (const [doc, shouldEdit] of [
		[{ title: rubyDoc.title, ns: 10, missing: true }, true],
		[{ ...rubyDoc, redirect: true }, true],
		[revision(rubyDoc, '文档未挂提示'), true],
		[revision(rubyDoc, warning('星海-interfacebot')), false],
		[{ ...rubyDoc, revisions: [{ revid: 124, slots: { main: { texthidden: true } } }] }, false],
		[undefined, false],
	] as const) {
		const api = mockApi((p) => ({
			query: { pages: p.prop === 'info' ? [ruby] : [revision(ruby, warning('星海-interfacebot')), ...doc ? [doc] : []] },
		}));
		const { edits, blocked } = await planWarningEdits(api, references);
		assert.deepEqual(edits.map(({ page, text }) => [page.title, text]), shouldEdit
			? [ [ruby.title, warning('[[User:星海-adminbot|星海-adminbot]]')] ] : []);
		assert.deepEqual(blocked.map(({ page }) => page.title), shouldEdit ? [] : [ruby.title]);
	}
});

test('Writes are revision guarded; only unresolved pages are reported and unresolved pages are reported again on the next run', async () => {
	const blocked = { ...ruby, pageid: 20, title: 'Template:No warning' };
	const blockedDoc = { ...blocked, pageid: 21, title: `${blocked.title}/doc` };
	const edited: MwApiParams[] = [];
	let docText = warning(foreign);
	let talkText = '';
	const api = mockApi((p) => {
		if (p.titles === 'User talk:星海子') {
			return { query: { pages: [{ lastrevid: 123 }] } };
		}
		return { query: { pages: p.prop === 'info'
			? [ruby, blocked]
			: [revision(ruby, '<noinclude>{{doc}}</noinclude>'), revision(rubyDoc, docText), revision(blocked, '<noinclude>{{doc}}</noinclude>'), revision(blockedDoc, '文档未挂提示')] } };
	}, (p, options) => {
		assert.equal(options?.retry, undefined);
		edited.push(p);
		if (p.title === rubyDoc.title) {
			docText = String(p.text);
		} else {
			talkText += String(p.text);
		}
		return { edit: { result: 'Success' } };
	});
	const refs = new Map<string, Set<WarningRole>>([ [ruby.title, new Set(['abot'])], [blocked.title, new Set(['bot'])] ]);
	await syncBotUseWarning(api, refs);
	await syncBotUseWarning(api, refs);
	assert.deepEqual(edited.map(({ title, nocreate, baserevid }) => [title, nocreate, baserevid]), [
		[rubyDoc.title, true, 123], ['User talk:星海子', true, 123], ['User talk:星海子', true, 123],
	]);
	assert.equal(edited[1]?.section, 'new');
	assert.match(talkText, /\[\[:Template:No warning\]\]：\[\[User:机娘星海酱\|机娘星海酱\]\]/u);
	assert.ok(!talkText.includes(ruby.title));
	assert.match(talkText, /~~~~$/u);
	const report = [{ page: ruby, desired: new Set([admin]) }, { page: blocked, desired: new Set([ordinary]) }];
	assert.equal(buildWarningNotice(report), buildWarningNotice([...report].reverse()));
	assert.notEqual(buildWarningNotice(report), buildWarningNotice([{ page: ruby, desired: new Set([ordinary]) }, report[1]]));
	assert.ok(!talkText.includes('<!--'));
});
