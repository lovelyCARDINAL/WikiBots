import assert from 'node:assert/strict';
import { test } from 'node:test';
import ts from 'typescript';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import excludedPages from '../data/moegirl/bot-use-warning-exclude.json' with { type: 'json' };
import { scanBotDependencySource, scanMoegirlDependencies } from '../tasks/moegirl/lib/bot-use-warning-scan.ts';
import { buildWarningNotice, collectMissingWarnings, dependencyExclusion, dependencyQueries, hasOwnedBotWarning } from '../tasks/moegirl/lib/bot-use-warning.ts';
import { auditBotUseWarning } from '../tasks/moegirl/report-bot-use-warning.ts';

function sourceRevision(pageid: number, content = '{{Bot use warning|bot=[[User:机娘星海酱]]}}') {
	return { pageid, revisions: [{ slots: { main: { content } } }] };
}

function mockApi(respond: (params: MwApiParams) => unknown): MediaWikiApi {
	return { post: (params: MwApiParams) => Promise.resolve({ data: respond(params) }) } as unknown as MediaWikiApi;
}

test('Dependency references retain titles and numeric IDs and de-duplicate each list', () => {
	assert.deepEqual(dependencyQueries(['Template:Ruby', '420215', 'Template:Ruby', '420215', 'Category:急需改进']), [
		{ titles: ['Template:Ruby', 'Category:急需改进'] }, { pageids: ['420215'] },
	]);
});

test('Warning scan follows redirects, checks the complete transclusion list, and skips missing and JSON pages', async () => {
	const requests: MwApiParams[] = [];
	const api = mockApi((params) => {
		requests.push(params);
		if (params.prop === 'revisions') {
			return { query: { pages: [sourceRevision(10), sourceRevision(21)] } };
		}
		if (params.titles) {
			return { query: { pages: [
				{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' },
				{ pageid: 20, ns: 828, title: 'Module:Nav', contentmodel: 'Scribunto' },
				{ pageid: 30, ns: 828, title: 'Module:Data/config.json', contentmodel: 'json' },
				{ ns: 10, title: 'Template:Missing', missing: true },
			] } };
		}
		if (params.pageids) {
			return { query: { pages: [
				{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' },
				{ pageid: 40, ns: 14, title: 'Category:Resolved', contentmodel: 'wikitext' },
			] } };
		}
		return params.eicontinue
			? { query: { embeddedin: [{ pageid: 21, title: 'Module:Nav/doc' }] } }
			: { query: { embeddedin: [{ pageid: 10, title: 'Template:Ruby' }] }, 'continue': { 'continue': '-||', eicontinue: 'test' } };
	});
	const missing = await collectMissingWarnings(api, ['Template:Furigana', 'Template:Missing', 'Module:Nav', 'Module:Data/config.json', '10', '40']);
	assert.deepEqual(missing.map(({ pageid }) => pageid), [40]);
	assert.equal(requests[0]?.redirects, true);
	assert.equal(requests[2]?.eititle, 'Template:Bot use warning');
	assert.equal(requests[3]?.eicontinue, 'test');
});

test('Incomplete warning lookup is not reported as missing', async () => {
	const api = mockApi((params) => params.titles
		? { query: { pages: [{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' }] } }
		: { query: { embeddedin: [] }, warnings: { query: 'partial' } });
	await assert.rejects(() => collectMissingWarnings(api, ['Template:Ruby']), /未返回完整/u);
});

test('Notice combines the missing pages into one section and ignores ordering for duplicate checks', () => {
	const template = { pageid: 10, ns: 10, title: 'Template:Ruby' };
	const category = { pageid: 40, ns: 14, title: 'Category:Resolved' };
	const notice = buildWarningNotice([template, category]);
	assert.match(notice.text, /\[\[:Category:Resolved\]\]/u);
	assert.match(notice.text, /~~~~$/u);
	assert.equal(notice.marker, buildWarningNotice([category, template]).marker);
	assert.notEqual(notice.marker, buildWarningNotice([template]).marker);
});

test('Audit opens one section on the intended talk page only when a new batch is missing', async () => {
	const page = { pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' };
	const edits: MwApiParams[] = [];
	let content = '';
	let missing = true;
	const api = Object.assign(mockApi((params) => {
		if (params.list === 'embeddedin') {
			return { query: { embeddedin: missing ? [] : [{ pageid: 10, title: 'Template:Ruby' }] } };
		}
		if (params.titles === 'User talk:星海子') {
			return { query: { pages: [{ revisions: [{ revid: 123, slots: { main: { content } } }] }] } };
		}
		return { query: { pages: [params.prop === 'revisions' ? sourceRevision(10) : page] } };
	}), {
		postWithToken: (_token: string, params: MwApiParams) => {
			edits.push(params);
			content += String(params.text);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	});
	await auditBotUseWarning(api, ['Template:Ruby']);
	await auditBotUseWarning(api, ['Template:Ruby']);
	missing = false;
	await auditBotUseWarning(api, ['Template:Ruby']);
	assert.equal(edits.length, 1);
	assert.equal(edits[0]?.title, 'User talk:星海子');
	assert.equal(edits[0]?.section, 'new');
	assert.equal(edits[0]?.baserevid, 123);
	assert.match(String(edits[0]?.text), /\[\[:Template:Ruby\]\]/u);
});

test('Automatic dependency scan reads source references but leaves page exclusions to configuration', () => {
	const source = ts.createSourceFile('sample.ts', [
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
	].join('\n'), ts.ScriptTarget.Latest, true);
	assert.deepEqual(scanBotDependencySource(source).sort(), [
		'420215', '582333', 'Category:急需改进', 'Module:Nav', 'Module:UserGroup', 'Template:Hlist',
		'Template:Navbox', 'Template:Navbox with columns', 'Template:Warn navbox',
		'Template:欢迎编辑', 'Template:欢迎編辑', 'User:星海子/月报',
		'User:星海子/BotConfig/task.json', '萌娘百科:受损文件详细信息',
	].sort());
});

test('Repository scan finds actual dependencies, including shared helpers, without a maintained input list', () => {
	const references = scanMoegirlDependencies(process.cwd(), excludedPages.sourcePaths);
	for (const item of ['420215', 'Template:Furigana', 'Template:MultiAnchor', 'Template:Navbox with columns', 'Module:Nav']) {
		assert.ok(references.includes(item), item);
	}
	assert.ok(!references.includes('Template:Bot use warning'));
	assert.ok(!references.includes('Template:信息栏2.0'));
});

test('Repository exclusions apply to the canonical page and ID', async () => {
	const api = mockApi((params) => params.titles
		? { query: { pages: [
			{ pageid: 10, ns: 10, title: 'Template:Ruby', contentmodel: 'wikitext' },
			{ pageid: 20, ns: 10, title: 'Template:Navbox', contentmodel: 'wikitext' },
			{ pageid: 30, ns: 10, title: 'Template:NoteTA', contentmodel: 'wikitext' },
		] } }
		: { query: { embeddedin: [] } });
	assert.deepEqual((await collectMissingWarnings(api,
		['Template:Furigana', 'Template:Navbox', 'Template:NoteTA'],
		{ pages: ['Template:ruby', '20'], prefixes: [] })).map(({ pageid }) => pageid), [30]);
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

test('A redirect is checked at its final page, including either standalone or redirected documentation', async () => {
	const requests: MwApiParams[] = [];
	const api = mockApi((params) => {
		requests.push(params);
		if (params.list === 'embeddedin') {
			return { query: { embeddedin: [
				{ pageid: 21, title: 'Template:Anchor/doc' },
				{ pageid: 22, title: 'Template:Shared/doc' },
			] } };
		}
		if (params.prop === 'revisions') {
			return { query: { pages: [sourceRevision(21), sourceRevision(22)] } };
		}
		if (Array.isArray(params.titles) && params.titles.includes('Template:Other/doc')) {
			return { query: {
				pages: [{ pageid: 22, ns: 10, title: 'Template:Shared/doc' }],
				redirects: [{ from: 'Template:Other/doc', to: 'Template:Shared/doc' }],
			} };
		}
		return { query: { pages: [
			{ pageid: 10, ns: 10, title: 'Template:Anchor', contentmodel: 'wikitext' },
			{ pageid: 11, ns: 10, title: 'Template:Other', contentmodel: 'wikitext' },
		], redirects: [{ from: 'Template:锚', to: 'Template:Anchor' }] } };
	});
	assert.deepEqual(await collectMissingWarnings(api, ['Template:锚', 'Template:Other']), []);
	assert.deepEqual(requests[2]?.titles, ['Template:Other/doc']);
	assert.equal(requests[2]?.redirects, true);
});

test('Repository patterns preserve report and user JSON exclusions before and after redirect resolution', async () => {
	const report = '萌娘百科:受损文件详细信息/图像1';
	const userJson = 'User:其他用户/Bot/config.JSON';
	const skip = dependencyExclusion(excludedPages);
	assert.ok(skip(report));
	assert.ok(skip(userJson));
	assert.ok(skip('Template:FULLPAGENAME'));
	assert.ok(!skip('Template:Ruby'));
	const api = mockApi((params) => {
		assert.deepEqual(params.titles, ['Template:Old title']);
		return { query: { pages: [{ pageid: 99, title: report, ns: 4, contentmodel: 'wikitext' }] } };
	});
	assert.deepEqual(await collectMissingWarnings(api, [report, userJson, 'Template:Old title'], excludedPages), []);
});

test('Warnings must list one of the four wiki bot accounts in bot or bots, not a display name or comment', () => {
	const good = [
		'{{Bot use warning|bot=[[User:机娘星海酱]]}}',
		'{{Bot use warning|bots=[[User:cewbot]]、[[U:星海-adminbot|显示名]]}}',
		'{{doc|content=<noinclude>{{Bot use warning|bot={{User|星海-interfacebot}}}}</noinclude>}}',
		'{{Bot use warning|bots=cewbot、星海-oversightbot}}',
	];
	const bad = [
		'{{Bot use warning|bots=[[User:cewbot|机娘星海酱]]}}',
		'{{Bot use warning|bot=[[User:星海子]]}}',
		'{{Bot use warning|bots=[[User:星海-adminbot2]]}}',
		'{{Bot use warning|bot=cewbot|note=[[User:星海-adminbot]]}}',
		'{{Bot use warning|bot=|bots=[[User:机娘星海酱]]}}',
		'<!-- {{Bot use warning|bot=[[User:星海-adminbot]]}} -->',
	];
	for (const source of good) {
		assert.ok(hasOwnedBotWarning(source), source);
	}
	for (const source of bad) {
		assert.ok(!hasOwnedBotWarning(source), source);
	}
});

test('Another bot’s warning does not satisfy the audit, while an unreadable warning is not called missing', async () => {
	const api = mockApi((params) => {
		if (params.list === 'embeddedin') {
			return { query: { embeddedin: [
				{ pageid: 10, title: 'Template:Broken anchors' },
				{ pageid: 20, title: 'Template:Invalid CGroup' },
				{ pageid: 40, title: 'Template:萌点/doc' },
			] } };
		}
		if (params.prop === 'revisions') {
			return { query: { pages: [
				sourceRevision(10, '{{Documentation|content=<noinclude>{{Bot use warning|bots=[[User:cewbot]]}}</noinclude>}}'),
				{ pageid: 20 },
				sourceRevision(40, '{{Bot use warning|bot=[[User:机娘星海酱]]。为此模板添加新功能前请先适配机器人。}}'),
			] } };
		}
		if (Array.isArray(params.titles) && params.titles.includes('Template:Broken anchors/doc')) {
			return { query: { pages: [] } };
		}
		return { query: { pages: [
			{ pageid: 10, title: 'Template:Broken anchors', ns: 10, contentmodel: 'wikitext' },
			{ pageid: 20, title: 'Template:Invalid CGroup', ns: 10, contentmodel: 'wikitext' },
			{ pageid: 30, title: 'Template:萌点', ns: 10, contentmodel: 'wikitext' },
		] } };
	});
	assert.deepEqual((await collectMissingWarnings(api, ['Template:Broken anchors', 'Template:Invalid CGroup', 'Template:萌点'])).map((p) => p.title), ['Template:Broken anchors']);
});
