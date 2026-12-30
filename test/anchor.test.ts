import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { test } from 'node:test';
import { setImmediate } from 'node:timers';
import { load } from 'cheerio';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { BotMediaWikiApi, RateLimitBudgetExceededError } from '#lib/api/mediaWikiApi.ts';
import logger from '#lib/runtime/logger.ts';
import { isArchiveSubpagePath, runArchiveAnchorRepair } from '#lib/wiki/anchor/archive.ts';
import { buildFuzzyAnchorMap, detectSectionChanges, extractAnchors, findBrokenAnchorLinks, loadFixAnchorConfig, reduceSectionTitle, rewriteAnchorLinks } from '#lib/wiki/anchor/index.ts';
import { runAnchorRepair } from '#lib/wiki/anchor/repair.ts';
import { createVariantRenameResolver } from '#lib/wiki/anchor/variant.ts';
import {
	computePageAnchorState, getBacklinks, getRequestedAnchorPage, getTargetLinks, resolveHistoricalRenames, saveTalkPage,
} from '#lib/wiki/anchor/wiki.ts';
import { MOEGIRL_SKIP_NAMESPACES } from '#moegirl/lib/anchor-config.ts';
import { QIUWEN_SKIP_LINK_SOURCE_NAMESPACES, getQiuwenTeahouseArchiveRoot } from '#qiuwen/lib/anchor-config.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

Parser.config = 'moegirl';

function json(data: object): Response {
	return Response.json(data, { headers: { 'retry-after': '0' } });
}

function client(fetch: typeof globalThis.fetch): BotMediaWikiApi {
	return new BotMediaWikiApi({ baseURL: 'https://wiki.example.invalid/api.php', fexiosConfigs: { fetch } });
}

test('omitting the target page or leaving it blank selects the normal scan', () => {
	assert.equal(getRequestedAnchorPage(), undefined);
	assert.equal(getRequestedAnchorPage(''), undefined);
	assert.equal(getRequestedAnchorPage('   '), undefined);
	assert.equal(getRequestedAnchorPage('  Talk:Example title  '), 'Talk:Example_title');
});

test('Moegirl excludes User talk from scheduled repair while keeping Module as a read-only anchor target', async (t) => {
	const now = Math.floor(Date.now() / 1000) * 1000;
	const oldTime = new Date(now - 60 * 60 * 1000).toISOString();
	const newTime = new Date(now - 10 * 60 * 1000).toISOString();
	let checkpointWrites = 0;
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		assert.ok(input.endsWith(init.method === 'GET' ? '/contents/moegirl/fix-anchor.txt?ref=time' : '/contents/moegirl/fix-anchor.txt'));
		if (init.method === 'PUT') {
			checkpointWrites++;
			const { content } = JSON.parse(String(init.body)) as { content: string };
			const saved = Buffer.from(content, 'base64').toString('utf8').trim();
			assert.ok(Date.parse(saved) > Date.parse(newTime));
			return Response.json({});
		}
		assert.equal(init.method, 'GET');
		return Response.json({
			type: 'file', sha: 'test-sha', encoding: 'base64',
			content: Buffer.from(`${oldTime}\n`).toString('base64'),
		});
	});
	const revisions: string[] = [];
	const writes: Array<{ title: string; text: string }> = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		const body = await input.formData();
		if (body.get('action') === 'edit') {
			writes.push({ title: String(body.get('title')), text: String(body.get('text')) });
			return json({ edit: { result: 'Success' } });
		}
		switch (body.get('list')) {
			case 'recentchanges':
				return json({ query: { recentchanges: body.get('rclimit') === '1'
					? [{ timestamp: oldTime }]
					: [{ title: 'Module:Example', timestamp: newTime }, { title: 'User talk:Example', timestamp: newTime }],
				} });
			case 'backlinks':
				assert.equal(body.get('bltitle'), 'Module:Example');
				return json({ query: { backlinks: [{ title: 'User:Example' }, { title: 'User talk:Backlink' }] } });
			case 'embeddedin':
				return json({ query: { embeddedin: [{ title: 'User talk:Notice' }, { title: 'Talk:Legacy' }] } });
		}
		if (body.get('prop') === 'redirects') {
			return json({ query: { pages: { 1: { redirects: [{ title: 'User talk:Redirect', fragment: 'Old' }] } } } });
		}
		assert.equal(body.get('prop'), 'revisions');
		const title = String(body.get('titles'));
		revisions.push(title);
		if (title === 'Module:Example') {
			return json({ query: { pages: { 1: { revisions: [
				{ revid: 11, timestamp: newTime, content: '== New title ==' },
				{ revid: 10, timestamp: oldTime, content: '== Old title ==' },
			] } } } });
		}
		const noticeLinks = ['[[User talk:Direct#Anchor]]', '[[Legacy alias#Anchor]]'];
		const contentByTitle: Record<string, string> = {
			'User:Example': '[[Module:Example#Old title]]',
			'Talk:Legacy': `{{Broken anchors\n|links=\n${noticeLinks.map((link) => `* ${link}`).join('\n')}\n}}`,
			Legacy: noticeLinks.join(' '),
			Legacy_alias: '== Anchor ==',
		};
		assert.ok(Object.hasOwn(contentByTitle, title), `Unexpected revision query for ${title}`);
		return json({ query: { pages: { 2: {
			...title === 'Legacy_alias' && { ns: 3 },
			revisions: [{ revid: 20, content: contentByTitle[title] }],
		} } } });
	});
	const config = { archiveTemplates: [], archivePages: [], archiveSubpages: [], ignorePages: [] };
	await runAnchorRepair(api, undefined, config, {
		skipNamespaces: MOEGIRL_SKIP_NAMESPACES, deniesEdit: () => false,
	});
	assert.deepEqual(revisions.toSorted(), ['Legacy', 'Legacy_alias', 'Module:Example', 'Talk:Legacy', 'User:Example']);
	assert.deepEqual(writes, [{ title: 'User:Example', text: '[[Module:Example#New_title]]' }]);
	assert.equal(checkpointWrites, 1);
});

test('Moegirl skips User talk targets in manual repairs and configured archive scans', async (t) => {
	const fetch = t.mock.fn(() => Promise.resolve(json({ query: {} })));
	const api = client(fetch);
	const config = { archiveTemplates: [], archivePages: [], archiveSubpages: [], ignorePages: [] };
	const options = { skipNamespaces: MOEGIRL_SKIP_NAMESPACES, deniesEdit: () => false };
	await runAnchorRepair(api, 'User talk:Example', config, options);
	await runArchiveAnchorRepair(api, 'User talk:Example', config, options);
	await runArchiveAnchorRepair(api, undefined, { ...config, archivePages: ['User talk:Example'] }, options);
	assert.equal(fetch.mock.callCount(), 0);
});

test('reduceSectionTitle and fuzzy rewriteAnchorLinks fix case, punctuation, and NFKC mismatches while skipping ambiguous collisions', () => {
	assert.equal(reduceSectionTitle('火花 -Reloaded-'), '火花reloaded');
	assert.equal(reduceSectionTitle('Ｆｏｏ（Bar）'), 'foobar');

	const targets = new Set(['Roselia翻唱歌曲', 'Roselia翻唱歌曲2']);
	const finalAnchors = new Set(['This_game', '火花-Reloaded-', 'Section_A', 'SectionA']);
	const fuzzyMap = buildFuzzyAnchorMap(finalAnchors);
	assert.equal(fuzzyMap.has('sectiona'), false);

	const result = rewriteAnchorLinks(
		'[[Roselia翻唱歌曲#This Game]] [[Roselia翻唱歌曲2#火花 -Reloaded-]] [[Roselia翻唱歌曲#Section_a]]',
		targets,
		new Map(),
		false,
		finalAnchors,
	);
	assert.equal(result.changed, true);
	assert.equal(
		result.content,
		'[[Roselia翻唱歌曲#This_game]] [[Roselia翻唱歌曲2#火花-Reloaded-]] [[Roselia翻唱歌曲#Section_a]]',
	);
});

test('getBacklinks stops pagination and returns exceededLimit when backlinks exceed maxBacklinks', async () => {
	let calls = 0;
	const api = client(() => {
		calls++;
		return Promise.resolve(json({
			'continue': { blcontinue: '0|100', 'continue': '-||' },
			query: {
				backlinks: [
					{ title: 'Page 1' },
					{ title: 'Page 2' },
					{ title: 'Page 3' },
				],
			},
		}));
	});

	const res = await getBacklinks(api, new Set(['Target']), { maxBacklinks: 2 });
	assert.equal(res.exceededLimit, true);
	assert.deepEqual(res.titles, []);
	assert.equal(calls, 1);
});

test('section redirects are editable candidates and can follow renamed and archived anchors', async () => {
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		const form = await input.formData();
		assert.equal(form.get('rdprop'), 'title|fragment');
		return json({ query: { pages: { 1: { redirects: [
			{ title: 'Section redirect', fragment: 'Old' },
			{ title: 'Plain redirect' },
		] } } } });
	});
	const { titles, sectionRedirects } = await getTargetLinks(api, 'Target');
	assert.deepEqual([...titles], ['Target', 'Section_redirect', 'Plain_redirect']);
	assert.deepEqual([...sectionRedirects], ['Section_redirect']);

	const redirect = '#重定向 [[Target#Old]]\n{{Keep this}}';
	assert.equal(
		rewriteAnchorLinks(redirect, titles, new Map([ ['Old', 'New'] ])).content,
		'#重定向 [[Target#New]]\n{{Keep this}}',
	);
	assert.equal(
		rewriteAnchorLinks(redirect, titles, new Map([ ['Old', { title: 'Target/存档', anchor: 'Old' }] ])).content,
		'#重定向 [[Target/存档#Old]]\n{{Keep this}}',
	);
	assert.equal(rewriteAnchorLinks('#REDIRECT [[Target]]', titles, new Map([ ['Old', 'New'] ])).changed, false);
});

test('anchor repairs keep the original Moegirl page spelling and namespace alias', () => {
	const titles = new Set(['Project_talk:讨论_版', 'Example_page']);
	const input = '[[萌娘百科讨论:讨论 版#Old]] [[example page#Old]] [[#Old]]';
	assert.equal(rewriteAnchorLinks(input, titles, new Map([ ['Old', 'New'] ]), true).content,
		'[[萌娘百科讨论:讨论 版#New]] [[example page#New]] [[#New]]');
	assert.equal(rewriteAnchorLinks('[[萌娘百科讨论:讨论 版#Old]]', titles, new Map([ ['Old', { title: 'Project_talk:讨论版/存档', anchor: 'New' }] ])).content,
		'[[萌娘百科讨论:讨论版/存档#New]]');
});

test('computePageAnchorState paginates beyond 15 revisions to cover the full sinceIso window', async () => {
	const sinceIso = '2026-11-29T00:00:00Z';
	const totalRevs = 25;
	const allRevs = Array.from({ length: totalRevs }, (_, idx) => {
		const revIndexFromNewest = idx;
		const ts = new Date(Date.parse('2026-11-30T10:00:00Z') - revIndexFromNewest * 3600_000).toISOString();
		// Oldest revision (idx === 24) is before sinceIso; rename happens at idx === 22 (within window, > 15 revs ago).
		const heading = revIndexFromNewest >= 23 ? '== Old Title ==' : '== New Title ==';
		return { revid: 1000 - idx, timestamp: ts, content: heading };
	});

	let calls = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		const form = await input.formData();
		calls++;
		if (!form.get('rvcontinue')) {
			return json({
				'continue': { rvcontinue: '15', 'continue': '||' },
				query: { pages: { 1: { revisions: allRevs.slice(0, 15) } } },
			});
		}
		return json({
			query: { pages: { 1: { revisions: allRevs.slice(15) } } },
		});
	});

	const state = await computePageAnchorState(api, 'Target', sinceIso);
	assert.equal(calls, 2);
	assert.equal(state.renameMap.get('Old_Title'), 'New_Title');
});

test('a target with no revisions in the checkpoint window still exposes its current anchors', async () => {
	const api = client(() => Promise.resolve(json({
		query: { pages: { 1: { revisions: [
			{ revid: 1, timestamp: '2026-05-01T00:00:00Z', content: '== Current title ==' },
		] } } },
	})));
	const state = await computePageAnchorState(api, 'Target', '2026-11-29T00:00:00Z');
	assert.deepEqual([...state.finalAnchors], ['Current_title']);
	assert.equal(state.renameMap.size, 0);
	assert.equal(state.brokenAnchors.size, 0);
});

test('resolveHistoricalRenames resolves older section renames to current anchors', async () => {
	const api = client(() => Promise.resolve(json({
		query: {
			pages: {
				1: {
					revisions: [
						{ revid: 3, timestamp: '2026-11-30T00:00:00Z', content: '== 最终章节名 ==' },
						{ revid: 2, timestamp: '2026-08-01T00:00:00Z', content: '== 中间章节名 ==' },
						{ revid: 1, timestamp: '2026-05-01T00:00:00Z', content: '== 初始章节名 ==' },
					],
				},
			},
		},
	})));

	const resolved = await resolveHistoricalRenames(
		api,
		'Target',
		new Set(['初始章节名']),
		new Set(['最终章节名']),
	);
	assert.equal(resolved.get('初始章节名'), '最终章节名');
});

test('extractAnchors skips occupied heading suffixes and preserves each heading’s case', () => {
	const { headings, all } = extractAnchors('== Foo ==\n== Foo_2 ==\n=== Foo ===\n== foo ==');
	assert.deepEqual(headings, ['Foo', 'Foo_2', 'Foo_3', 'foo_4']);
	assert.deepEqual([...all], headings);
});

test('extractAnchors treats generated suffixes as occupied and non-ASCII case as distinct', () => {
	const { headings } = extractAnchors('== Foo ==\n== Foo ==\n== FOO_2 ==\n== Äbc ==\n== äbc ==\n== ÄBC ==');
	assert.deepEqual(headings, ['Foo', 'Foo_2', 'FOO_2_2', 'Äbc', 'äbc', 'ÄBC_2']);
	assert.deepEqual(extractAnchors('== Foo ==').headings, ['Foo']);
});

test('extractAnchors handles Moegirlpedia Template:Anchor, Template:锚, and Template:MultiAnchor accurately', () => {
	const { all } = extractAnchors([
		'{{Anchor|锚点一|显示文本}}',
		'{{锚|锚点二|展示}}',
		'{{MultiAnchor|多锚1|多锚2}}',
		'{{Multianchor|连续1||中断后}}',
	].join('\n'));

	assert.equal(all.has('锚点一'), true);
	assert.equal(all.has('显示文本'), false);
	assert.equal(all.has('锚点二'), true);
	assert.equal(all.has('展示'), false);
	assert.equal(all.has('多锚1'), true);
	assert.equal(all.has('多锚2'), true);
	assert.equal(all.has('连续1'), true);
	assert.equal(all.has('中断后'), false);
});

test('template anchor extraction preserves continuous and sparse positional parameter rules', () => {
	const source = '{{MultiAnchor|一||3=三|named=忽略|7=七}}{{Anchor|八|忽略}}';
	assert.deepEqual([...extractAnchors(source).all], ['一', '八']);
	assert.deepEqual([...extractAnchors(source, { stopOnEmptyMultiArg: false }).all], ['一', '三', '七', '八']);
});

test('section links reject mixed archive targets and preserve explicit nopage', () => {
	const titles = new Set(['Target']);
	const templateNames = /^Template:Section_link$/i;
	const archive = new Map([ ['Old', { title: 'Target/archive', anchor: 'New' }] ]);
	const skipped: string[] = [];
	const options = { templateNames, onMixedArchiveTargets: (template: string) => skipped.push(template) };
	const mixed = '{{Section link|Target#Old|Keep}}';
	assert.equal(rewriteAnchorLinks(mixed, titles, archive, false, undefined, options).content, mixed);
	assert.deepEqual(skipped, [mixed]);
	assert.equal(rewriteAnchorLinks('{{Section link||Old|nopage=no}}', titles, archive, true, undefined, options).content,
		'{{Section link|Target/archive|New|nopage=no}}');
	assert.equal(rewriteAnchorLinks('{{Section link||Old}}', titles, archive, true, undefined, options).content,
		'{{Section link|Target/archive|New|nopage=yes}}');
	assert.deepEqual(findBrokenAnchorLinks('[[Target#Old|label]] {{Section link|Target|Old}}', titles, new Set(['Old']), false, templateNames), [
		'<nowiki>[[Target#Old|label]]</nowiki> 锚点（Old）已失效。',
	]);
});

test('isArchiveSubpagePath matches date and prefixed archive paths while excluding drafts and normal subpages', () => {
	assert.equal(isArchiveSubpagePath('存档/2026年1月'), true);
	assert.equal(isArchiveSubpagePath('2024年存档'), true);
	assert.equal(isArchiveSubpagePath('Archive 1'), true);
	assert.equal(isArchiveSubpagePath('2025年1月'), true);
	assert.equal(isArchiveSubpagePath('2025/01'), true);
	assert.equal(isArchiveSubpagePath('存檔/2025/01'), true);

	assert.equal(isArchiveSubpagePath('提问求助'), false);
	assert.equal(isArchiveSubpagePath('doc'), false);
	assert.equal(isArchiveSubpagePath('沙盒/2025年存档'), false);
	assert.equal(isArchiveSubpagePath('草稿'), false);
	assert.equal(isArchiveSubpagePath('未归档'), false);
	assert.equal(isArchiveSubpagePath('ArchivesMetadata'), false);
	assert.equal(isArchiveSubpagePath('2025-年度报告'), false);
	assert.equal(isArchiveSubpagePath('2025/13'), false);
	assert.equal(isArchiveSubpagePath('2025年13月'), false);
	assert.equal(isArchiveSubpagePath('存档/说明'), false);
	assert.equal(isArchiveSubpagePath('子版/存档'), false);
});

test('talk notices use guarded edits and delete only empty existing pages when allowed', async () => {
	const writes: FormData[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		const form = await input.formData();
		if (form.get('action') === 'query') {
			assert.equal(form.get('meta'), 'userinfo');
			return json({ query: { userinfo: { rights: ['edit', 'delete'] } } });
		}
		writes.push(form);
		if (form.get('action') === 'delete') {
			return form.get('title') === 'Talk:SweepProtected'
				? json({ error: { code: 'permissiondenied', info: 'Cannot delete' } })
				: json({ 'delete': { title: form.get('title'), logid: 1 } });
		}
		return json({ edit: { result: 'Success' } });
	});
	const removed = { addedCount: 0, removedCount: 1, templateRemoved: true };
	await saveTalkPage(api, 'Talk:Blanked', { ...removed, content: '  \n' }, 42, { tags: 'Bot' });
	await saveTalkPage(api, 'Talk:Remaining', { ...removed, content: '== 讨论 ==\n' }, 43);
	await saveTalkPage(api, 'Talk:SweepProtected', { ...removed, content: '' }, 44);
	await saveTalkPage(api, 'Talk:New', { content: '{{Broken anchors}}', addedCount: 1, removedCount: 0, templateRemoved: false });

	assert.deepEqual(writes.map((form) => [form.get('action'), form.get('title')]), [
		['delete', 'Talk:Blanked'],
		['edit', 'Talk:Remaining'],
		['delete', 'Talk:SweepProtected'],
		['edit', 'Talk:SweepProtected'],
		['edit', 'Talk:New'],
	]);
	assert.equal(writes[0].get('tags'), 'Bot');
	assert.equal(String(writes[1].get('text')).replace(/\r\n/g, '\n'), '== 讨论 ==\n');
	assert.equal(writes[3].get('baserevid'), '44');
	assert.equal(writes[3].get('text'), '');
	assert.ok(writes[3].has('nocreate'));
	assert.ok(!writes[3].has('createonly'));
	assert.ok(writes[4].has('createonly'));
	assert.ok(!writes[4].has('nocreate'));
});

function variantClient(convert: (anchor: string) => string | undefined, onRequest: (text: string) => void): BotMediaWikiApi {
	return client(async (input) => {
		assert.ok(input instanceof Request);
		const form = await input.formData();
		assert.equal(form.get('action'), 'parse');
		assert.equal(form.get('variant'), 'zh-hans');
		const text = String(form.get('text'));
		onRequest(text);
		const $ = load(text, null, false);
		$('span').each((_, element) => {
			const span = $(element);
			const converted = convert(span.text());
			if (converted === undefined) {
				span.remove();
			} else {
				span.text(converted);
			}
		});
		return json({ parse: { text: $.html() } });
	});
}

test('variant matching resolves direct conversions and skips ambiguous or unrelated aliases', async () => {
	const dict: Record<string, string> = {
		活动解锁歌曲: '活动解锁歌曲',
		活動解鎖歌曲: '活动解锁歌曲',
		樂曲列表: '乐曲列表',
		乐曲列表: '乐曲列表',
		'歌曲（Special）': '歌曲（Special）',
		'歌曲(Special)': '歌曲(Special)',
		舊章節: '旧章节',
		旧章節: '旧章节',
		乾麵: '干面',
		幹麵: '干面',
	};

	let parseCalls = 0;
	const resolve = createVariantRenameResolver(variantClient(
		(anchor) => dict[anchor] ?? anchor, () => { parseCalls++; },
	));

	const nonHan = await resolve(new Set(['English_Section']), new Set(['English_section']));
	assert.equal(nonHan.size, 0);
	assert.equal(parseCalls, 0);

	const finalAnchors = new Set(['活动解锁歌曲', '樂曲列表', '歌曲（Special）', '舊章節', '旧章節', '乾麵']);
	const missing = new Set(['活動解鎖歌曲', '乐曲列表', '歌曲(Special)', '旧章节', '幹麵']);
	const resolved = await resolve(missing, finalAnchors);

	assert.equal(parseCalls, 1);
	assert.equal(resolved.get('活動解鎖歌曲'), '活动解锁歌曲');
	assert.equal(resolved.get('乐曲列表'), '樂曲列表');
	assert.equal(resolved.get('歌曲(Special)'), '歌曲（Special）');
	assert.equal(resolved.has('旧章节'), false);
	assert.equal(resolved.has('幹麵'), false);

	const cachedResolved = await resolve(new Set(['活動解鎖歌曲']), finalAnchors);
	assert.equal(parseCalls, 1);
	assert.equal(cachedResolved.get('活動解鎖歌曲'), '活动解锁歌曲');
});

test('variant matching batches distinct concurrent calls and escapes magic words/wikitext', async () => {
	let parseCalls = 0;
	let sentText = '';
	const resolve = createVariantRenameResolver(variantClient((anchor) => anchor.replaceAll('繁', '简'), (text) => {
		parseCalls++;
		sentText = text;
	}));

	const finalAnchors = new Set(['__NOTOC__[简]', '测试简']);
	const [res1, res2] = await Promise.all([
		resolve(new Set(['__NOTOC__[繁]']), finalAnchors),
		resolve(new Set(['测试繁']), finalAnchors),
	]);

	assert.equal(parseCalls, 1);
	assert.match(sentText, /&#95;&#95;NOTOC&#95;&#95;&#91;繁&#93;/);
	assert.equal(res1.get('__NOTOC__[繁]'), '__NOTOC__[简]');
	assert.equal(res2.get('测试繁'), '测试简');
});

test('variant matching caches incomplete replies without inferring missing conversions', async () => {
	let parseCalls = 0;
	const resolve = createVariantRenameResolver(variantClient((anchor) => ({
		簡体章: '简体章',
		簡體章: undefined,
		'臺灣，要聞': '台湾，要闻',
		台湾要闻: undefined,
	})[anchor as '簡体章'] ?? (['簡體章', '台湾要闻'].includes(anchor) ? undefined : anchor), () => { parseCalls++; }));
	const collision = new Set(['简体章', '簡體章']);
	const missingResult = new Set(['台湾要闻']);
	const current = new Set(['臺灣，要聞']);
	const results = await Promise.all([
		resolve(new Set(['簡体章']), collision),
		resolve(missingResult, current),
	]);
	assert.ok(results.every((result) => result.size === 0));
	assert.equal((await resolve(missingResult, current)).size, 0);
	assert.equal(parseCalls, 1);
});

test('variant matching propagates exhausted retries without a new request for each candidate', async () => {
	const error = new MediaWikiApiError([{ code: 'maxlag', text: 'Database lag after retry budget' }]);
	let attempts = 0;
	const api = {
		post: () => {
			attempts++;
			return Promise.reject(error);
		},
	} as unknown as MediaWikiApi;
	const resolve = createVariantRenameResolver(api);
	const results = await Promise.allSettled([
		resolve(new Set(['繁體']), new Set(['繁体'])),
		resolve(new Set(['樂曲']), new Set(['乐曲'])),
	]);
	assert.ok(results.every((result) => result.status === 'rejected' && result.reason === error));
	await assert.rejects(resolve(new Set(['舊章節']), new Set(['旧章节'])), (reason) => reason === error);
	assert.equal(attempts, 1);
});

test('an explicitly disabled parse action degrades without repeated conversion requests', async () => {
	let attempts = 0;
	const resolve = createVariantRenameResolver(client(() => {
		attempts++;
		return Promise.resolve(json({ error: { code: 'action-notallowed', info: 'Unauthorized API call' } }));
	}));
	assert.equal((await resolve(new Set(['繁體']), new Set(['繁体']))).size, 0);
	assert.equal((await resolve(new Set(['樂曲']), new Set(['乐曲']))).size, 0);
	assert.equal(attempts, 1);
});

test('Qiuwen teahouse archives use the matching categorized directory only', async (t) => {
	const originalConfig = Parser.config;
	useQiuwenParser();
	t.after(() => {
		Parser.config = originalConfig;
	});
	const board = Parser.normalizeTitle('求闻百科讨论:茶馆/方针').getTitle();
	const archive = Parser.normalizeTitle('求闻百科讨论:茶馆/存档/方针/2022年08月').getTitle();
	const sibling = Parser.normalizeTitle('求闻百科讨论:茶馆/存档/技术/2022年08月').getTitle();
	const uncategorized = Parser.normalizeTitle('求闻百科讨论:茶馆/存档/方针/2022年09月').getTitle();
	const categories = [{ title: 'Category:讨论页存档' }];
	const reads: string[] = [];
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'allpages') {
				return Promise.resolve({ data: { query: { allpages: [] } } });
			}
			if (params.generator === 'allpages') {
				assert.equal(params.gapprefix, '茶馆/存档/方针/');
				assert.equal(params.gapnamespace, '5');
				assert.equal(params.clcategories, 'Category:讨论页存档');
				assert.equal(params.cllimit, 'max');
				return Promise.resolve({ data: { query: { pages: [
					{ title: archive, categories }, { title: sibling, categories }, { title: uncategorized },
				] } } });
			}
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: [{ title: 'Linker' }, { title: archive }] } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: board }] } } });
			}
			const title = String(params.titles);
			reads.push(title);
			const content = title === board ? '== Current ==' : title === archive ? '== Old ==' : `[[${board}#Old]]`;
			return Promise.resolve({ data: { query: { pages: [{ title, revisions: [{ revid: 1, content }] }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;

	assert.equal(getQiuwenTeahouseArchiveRoot('Talk:茶馆/方针'), undefined);
	assert.equal(getQiuwenTeahouseArchiveRoot(archive), undefined);
	await runArchiveAnchorRepair(api, board, {
		ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [],
	}, { deniesEdit: () => false, getAdditionalArchiveRoot: getQiuwenTeahouseArchiveRoot });
	assert.deepEqual(reads.filter((title) => title !== board), [archive, 'Linker']);
	assert.equal(writes.length, 1);
	assert.equal(writes[0]?.title, 'Linker');
	assert.equal(Parser.normalizeTitle(String(writes[0]?.text).slice(2, -2)).getTitle(), archive);
	assert.match(String(writes[0]?.text), /#Old\]\]$/);
});

test('Qiuwen daily repair lazily shares the teahouse archive map and prefers unique matches to fuzzy matches', async (t) => {
	const originalConfig = Parser.config;
	useQiuwenParser();
	t.after(() => {
		Parser.config = originalConfig;
	});
	const board = Parser.normalizeTitle('求闻百科讨论:茶馆/方针').getTitle();
	const archive = Parser.normalizeTitle('求闻百科讨论:茶馆/存档/方针/2022年08月').getTitle();
	const nextArchive = Parser.normalizeTitle('求闻百科讨论:茶馆/存档/方针/2022年09月').getTitle();
	const writes: MwApiParams[] = [];
	let archiveQueries = 0;
	const recent = new Date().toISOString();
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'allpages') {
				return Promise.resolve({ data: { query: { allpages: [] } } });
			}
			if (params.generator === 'allpages') {
				archiveQueries++;
				assert.equal(params.gapprefix, '茶馆/存档/方针/');
				return Promise.resolve({ data: {
					warnings: [
						{ module: 'other', code: 'unrelated', text: 'An unrelated warning' },
						{ module: 'categories', code: 'deprecated-parameter', text: 'Deprecated parameter' },
					],
					query: { pages: [archive, nextArchive].map((title) => ({
						title, categories: [{ title: 'Category:讨论页存档' }],
					})) },
				} });
			}
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: [{ title: 'Linker' }, { title: 'Another' }] } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: board }] } } });
			}
			assert.equal(params.prop, 'revisions');
			const title = String(params.titles);
			const content = title === board ? '== Topic! ==\n== Same! =='
				: title === archive ? '== Topic ==\n== Same =='
					: title === nextArchive ? '== Same ==' : `[[${board}#Topic]] [[${board}#Same]]`;
			return Promise.resolve({ data: { query: { pages: [{ title, revisions: [{ revid: 1, content, timestamp: recent }] }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await runAnchorRepair(api, board, { ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [] }, {
		deniesEdit: () => false, getAdditionalArchiveRoot: getQiuwenTeahouseArchiveRoot,
	});
	assert.equal(archiveQueries, 1);
	assert.deepEqual(writes.map(({ title }) => title).sort(), ['Another', 'Linker']);
	for (const { text } of writes) {
		const [moved, unchanged] = String(text).match(/\[\[.*?\]\]/g) ?? [];
		assert.equal(Parser.normalizeTitle(moved!.slice(2, -2)).getTitle(), archive);
		assert.match(moved!, /#Topic\]\]$/);
		assert.equal(unchanged, `[[${board}#Same]]`);
	}
});

for (const mode of ['error', 'legacy warning', 'modern warning'] as const) {
	test(`Qiuwen daily repair keeps verified renames after an archive catalog ${mode}`, async (t) => {
		const originalConfig = Parser.config;
		const previousExit = process.exitCode;
		useQiuwenParser();
		t.after(() => {
			Parser.config = originalConfig;
			process.exitCode = previousExit;
		});
		const warn = t.mock.method(logger, 'warn', () => {});
		const board = Parser.normalizeTitle('求闻百科讨论:茶馆/方针').getTitle();
		const recent = new Date().toISOString();
		const writes: MwApiParams[] = [];
		let archiveQueries = 0;
		const input = `[[${board}#Old title]] [[${board}#Topic]]`;
		const api = {
			post: (params: MwApiParams) => {
				if (params.list === 'allpages') {
					return Promise.resolve({ data: { query: { allpages: [] } } });
				}
				if (params.generator === 'allpages') {
					archiveQueries++;
					if (mode === 'error') {
						return Promise.reject(new Error('archive catalog offline'));
					}
					const warnings = mode === 'legacy warning' ? { categories: { '*': 'Categories query incomplete' } }
						: [{ module: 'main', code: 'result-truncated', text: 'Result truncated' }];
					return Promise.resolve({ data: { warnings, query: { pages: [] } } });
				}
				if (params.list === 'backlinks') {
					return Promise.resolve({ data: { query: { backlinks: [{ title: 'Talk:One' }, { title: 'Talk:Two' }] } } });
				}
				if (params.prop === 'redirects') {
					return Promise.resolve({ data: { query: { pages: [{ title: board }] } } });
				}
				assert.equal(params.prop, 'revisions');
				const title = String(params.titles);
				const revisions = title === board ? [
					{ revid: 2, content: '== New title ==\n== Topic! ==', timestamp: recent },
					{ revid: 1, content: '== Old title ==\n== Topic! ==', timestamp: recent },
				] : [{ revid: 3, content: input, timestamp: recent }];
				return Promise.resolve({ data: { query: { pages: [{ title, revisions }] } } });
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				writes.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await runAnchorRepair(api, board, { ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [] }, {
			deniesEdit: () => false, getAdditionalArchiveRoot: getQiuwenTeahouseArchiveRoot,
		});
		assert.equal(archiveQueries, 1);
		const warning = mode === 'error' ? /archive catalog offline/ : /存档目录分类结果可能不完整/;
		assert.equal(warn.mock.calls.filter(({ arguments: [message] }) => warning.test(String(message))).length, 1);
		assert.equal(process.exitCode, mode === 'error' ? 1 : previousExit);
		assert.deepEqual(writes.map(({ title }) => title).sort(), ['Talk:One', 'Talk:Two']);
		for (const { text } of writes) {
			assert.equal(text, `[[${board}#New_title]] [[${board}#Topic]]`);
		}
	});
}

test('Qiuwen daily repair checks User targets without rewriting User backlinks', async () => {
	const writes: MwApiParams[] = [];
	const reads: string[] = [];
	const target = 'User:Example';
	const recent = new Date().toISOString();
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: [{ title: 'Linker' }, { title: 'User:Linker' }] } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: target }] } } });
			}
			const title = String(params.titles);
			reads.push(title);
			const revisions = title === target ? [
				{ revid: 2, timestamp: recent, content: '== New title ==' },
				{ revid: 1, timestamp: recent, content: '== Old title ==' },
			] : [{ revid: 3, content: `[[${target}#Old title]]` }];
			return Promise.resolve({ data: { query: { pages: [{ title, revisions }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await runAnchorRepair(api, target, { ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [] }, {
		deniesEdit: () => false, skipLinkSourceNamespaces: QIUWEN_SKIP_LINK_SOURCE_NAMESPACES,
	});
	assert.ok(reads.includes(target));
	assert.ok(!reads.includes('User:Linker'));
	assert.deepEqual(writes.map(({ title, text }) => [title, text]), [
		['Linker', '[[User:Example#New_title]]'],
	]);
});

test('archive anchor repair continues after a protected backlink and recomputes a conflict on the fresh revision', async (t) => {
	const warn = t.mock.method(logger, 'warn', () => {});
	const protectionWarn = t.mock.method(console, 'warn', () => {});
	const titles = ['Protected', 'Conflicted', 'One', 'Two', 'Three', 'Later'];
	const writes: MwApiParams[] = [];
	let readAgain = false;
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'allpages') {
				return Promise.resolve({ data: { query: { allpages: [{ title: readAgain ? 'Board/2025' : 'Board/Archive' }] } } });
			}
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: titles.map((title) => ({ title })) } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: 'Board' }] } } });
			}
			const title = String(params.titles);
			const [revid, content] = title === 'Board' ? [1, '== Current ==']
				: title === 'Board/Archive' || title === 'Board/2025' ? [1, '== Old ==']
					: title === 'Conflicted' && readAgain ? [2, 'New text [[Board#Old]]'] : [1, '[[Board#Old]]'];
			return Promise.resolve({ data: { query: { pages: [{ title, revisions: [{ revid, content }] }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			assert.equal(warn.mock.callCount(), 0);
			writes.push(params);
			if (params.title === 'Protected') {
				return Promise.reject(new MediaWikiApiError([{ code: 'protectedpage', text: 'Page is protected' }]));
			}
			if (params.title === 'Conflicted' && params.baserevid === 1) {
				readAgain = true;
				return Promise.reject(new MediaWikiApiError([{ code: 'editconflict', text: 'Edit conflict' }]));
			}
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	const { exitCode } = process;
	await runArchiveAnchorRepair(api, 'Board', {
		ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [],
	}, { deniesEdit: () => false });
	assert.equal(process.exitCode, exitCode);
	assert.ok(writes.some(({ title }) => title === 'Later'));
	assert.deepEqual(writes.filter(({ title }) => title === 'Conflicted').map(({ baserevid, text }) => [baserevid, text]), [
		[1, '[[Board/Archive#Old]]'], [2, 'New text [[Board/2025#Old]]'],
	]);
	assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
		'锚点页面处理汇总：跳过 1 项，失败 0 项。',
	]);
	assert.match(String(protectionWarn.mock.calls[0]?.arguments[0]), /Protected.*protectedpage.*Page is protected/);
});

for (const unexpected of [false, true]) {
	test(`scheduled anchor repair isolates backlink and sweep failures (${unexpected ? 'keeps' : 'advances'} checkpoint)`, async (t) => {
		const warn = t.mock.method(logger, 'warn', () => {});
		const protectionWarn = t.mock.method(console, 'warn', () => {});
		const now = Date.parse('2026-12-04T03:00:00Z');
		t.mock.method(Date, 'now', () => now);
		const oldTime = new Date(now - 60 * 60 * 1000).toISOString();
		const newTime = new Date(now - 10 * 60 * 1000).toISOString();
		let checkpoint = oldTime;
		const checkpointWrites: string[] = [];
		t.mock.method(globalThis, 'fetch', (url: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
			assert.ok(url.endsWith(init.method === 'GET' ? '/contents/qiuwen/fix-anchor.txt?ref=time' : '/contents/qiuwen/fix-anchor.txt'));
			if (init.method === 'PUT') {
				const { content, sha } = JSON.parse(String(init.body)) as { content: string; sha: string };
				assert.equal(sha, 'test-sha');
				checkpoint = Buffer.from(content, 'base64').toString('utf8').trim();
				checkpointWrites.push(checkpoint);
				return json({});
			}
			assert.equal(init.method, 'GET');
			return json({ type: 'file', sha: 'test-sha', encoding: 'base64', content: Buffer.from(`${checkpoint}\n`).toString('base64') });
		});
		const backlinks = ['Protected', 'Linker1', 'Linker2', 'Linker3', 'LaterLinker'];
		const talks = ['Talk:SweepProtected', 'Talk:Other1', 'Talk:Other2', 'Talk:LaterTalk'];
		const writes: string[] = [];
		const api = client(async (input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await input.formData();
			const title = String(body.get('titles'));
			if (body.get('action') === 'edit') {
				const edited = String(body.get('title'));
				writes.push(edited);
				assert.equal(warn.mock.callCount(), 0);
				if (edited === 'Protected' || edited === 'Talk:SweepProtected') {
					return json({ errors: [{ code: unexpected && edited === 'Protected' ? 'testfailure' : 'protectedpage', text: 'Cannot edit' }] });
				}
				return json({ edit: { result: 'Success' } });
			}
			if (body.get('meta') === 'userinfo') {
				return json({ query: { userinfo: { rights: [] } } });
			}
			switch (body.get('list')) {
				case 'recentchanges':
					return json({ query: { recentchanges: body.get('rclimit') === '1'
						? [{ timestamp: oldTime }]
						: [{ title: 'Target', timestamp: newTime }],
					} });
				case 'backlinks':
					return json({ query: { backlinks: backlinks.map((page) => ({ title: page })) } });
				case 'embeddedin':
					return json({ query: { embeddedin: talks.map((page) => ({ title: page })) } });
			}
			if (body.get('prop') === 'redirects') {
				return json({ query: { pages: [{ title }] } });
			}
			assert.equal(body.get('prop'), 'revisions');
			const revisions = title === 'Target'
				? [{ revid: 11, timestamp: newTime, content: '== New title ==' }, { revid: 10, timestamp: oldTime, content: '== Old title ==' }]
				: [{ revid: 20, content: talks.includes(title) ? '{{Broken anchors\n|links=\n* [[Target#Old title]]\n}}\nKeep this note.'
					: backlinks.includes(title) ? '[[Target#Old title]]' : 'Other text' }];
			return json({ query: { pages: [{ title, revisions }] } });
		});
		const { exitCode } = process;
		t.after(() => {
			process.exitCode = exitCode;
		});
		await runAnchorRepair(api, undefined, {
			ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [],
		}, { deniesEdit: () => false, checkpointSite: 'qiuwen' });
		assert.ok(writes.includes('LaterLinker'));
		assert.equal(writes.includes('Talk:LaterTalk'), !unexpected);
		assert.deepEqual(checkpointWrites, unexpected ? [] : ['2026-12-04T02:58:00.000Z']);
		assert.equal(process.exitCode, unexpected ? 1 : exitCode);
		assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
			`锚点页面处理汇总：跳过 ${unexpected ? 0 : 2} 项，失败 ${unexpected ? 1 : 0} 项。`,
			...unexpected ? ['[失败] Protected：Cannot edit'] : [],
		]);
		assert.deepEqual(protectionWarn.mock.calls.map(({ arguments: args }) => String(args[0]).split(' 跳过:')[0]), [
			...unexpected ? [
				'推进锚点进度未执行：区间 [2026-12-04T02:00:00.000Z, 2026-12-04T02:58:00.000Z) 未完成，下次从已保存的进度续跑。',
				'清理讨论页锚点提示未执行：仍有未完成的扫描区间，已完成区间的进度已保存；下次从断点续跑。',
			] : ['[PROTECTED] Protected', '[PROTECTED] Talk:SweepProtected'],
		]);
	});
}

test('anchor notification reuses candidate parsing and reparses after a talk page conflict', async (t) => {
	const oldLink = '[[Target#Removed|Original link]]';
	const freshLink = '[[Target#Removed|Fresh link]]';
	const originalParse = Parser.parse.bind(Parser);
	const candidateParses: string[] = [];
	t.mock.method(Parser, 'parse', (...args: Parameters<typeof Parser.parse>) => {
		if (args[0] === oldLink || args[0] === freshLink) {
			candidateParses.push(args[0]);
		}
		return originalParse(...args);
	});
	const writes: MwApiParams[] = [];
	let created = false;
	const newer = '== Kept ==\nA separate section.';
	const older = '== Kept ==\nA separate section.\n== Removed ==\nOriginal material.';
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: [{ title: 'Linker' }] } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: params.titles }] } } });
			}
			assert.equal(params.prop, 'revisions');
			const title = String(params.titles);
			const recent = new Date().toISOString();
			const revisions = title === 'Target' ? [
				{ revid: 2, content: newer, timestamp: recent },
				{ revid: 1, content: older, timestamp: recent },
			] : title === 'Linker' ? [{ revid: created ? 5 : 3, content: created ? freshLink : oldLink }]
				: created ? [{ revid: 4, content: 'New discussion.' }] : undefined;
			return Promise.resolve({ data: { query: { pages: [{ title, revisions }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			if (!created) {
				created = true;
				return Promise.reject(new MediaWikiApiError([{ code: 'articleexists', text: 'Already exists' }]));
			}
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;

	await runAnchorRepair(api, 'Target', { ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [] }, { deniesEdit: () => false });
	assert.deepEqual(writes.map(({ title, createonly, baserevid }) => [title, createonly, baserevid]), [
		['Talk:Linker', true, undefined], ['Talk:Linker', undefined, 4],
	]);
	assert.deepEqual(candidateParses, [oldLink, freshLink]);
	assert.ok(String(writes[0]?.text).includes(oldLink));
	assert.ok(String(writes.at(-1)?.text).includes(freshLink));
	assert.match(String(writes.at(-1)?.text), /New discussion\./);
});

test('ordinary anchor conflict rechecks the target before replaying the backlink edit', async () => {
	let restored = false;
	let historyReads = 0;
	const writes: MwApiParams[] = [];
	const recent = new Date().toISOString();
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: [{ title: 'Linker' }] } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: params.titles }] } } });
			}
			assert.equal(params.prop, 'revisions');
			const title = String(params.titles);
			if (title === 'Target' && params.rvdir === 'older') {
				historyReads++;
			}
			const revisions = title === 'Target' ? [
				...restored ? [{ revid: 3, timestamp: recent, content: '== Old title ==' }] : [],
				{ revid: 2, timestamp: recent, content: '== New title ==' },
				{ revid: 1, timestamp: recent, content: '== Old title ==' },
			] : [{ revid: restored ? 5 : 4, content: '[[Target#Old title]]' }];
			return Promise.resolve({ data: { query: { pages: [{ title, revisions }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			if (!restored) {
				restored = true;
				return Promise.reject(new MediaWikiApiError([{ code: 'editconflict', text: 'Edit conflict' }]));
			}
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await runAnchorRepair(api, 'Target', { ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [] }, { deniesEdit: () => false });
	assert.deepEqual(writes.map(({ title, baserevid, text }) => [title, baserevid, text]), [
		['Linker', 4, '[[Target#New_title]]'],
	]);
	assert.equal(historyReads, 2);
});

for (const archive of [true, false]) {
	test(`fatal error stops a pending ${archive ? 'archive edit in another board' : 'ordinary talk-page edit'}`, { timeout: 2000 }, async () => {
		const fatal = archive ? new RateLimitBudgetExceededError(500_000, 300_000)
			: new MediaWikiApiError([{ code: 'readapidenied', text: 'API access lost' }]);
		const waiting = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const writes: string[] = [];
		const pendingTitle = archive ? 'Pending' : 'Talk:Pending';
		const recent = new Date().toISOString();
		let writeSignal: AbortSignal | undefined;
		const api = {
			post: async (params: MwApiParams) => {
				const title = String(params.titles);
				if (params.list === 'allpages') {
					return { data: { query: { allpages: [{ title: `${String(params.apprefix)}Archive` }] } } };
				}
				if (params.list === 'backlinks') {
					const backlinks = archive ? [{ title: params.bltitle === 'BoardA' ? 'Failing' : 'Pending' }]
						: [{ title: 'Failing' }, { title: 'Pending' }];
					return { data: { query: { backlinks } } };
				}
				if (params.prop === 'redirects') {
					return { data: { query: { pages: [{ title }] } } };
				}
				assert.equal(params.prop, 'revisions');
				if (title === pendingTitle) {
					waiting.resolve();
					await release.promise;
				}
				const revisions = archive
					? [{ revid: 1, content: title.endsWith('/Archive') ? '== Old ==' : title.startsWith('Board') ? '== Current =='
						: title === 'Failing' ? '[[BoardA#Old]]' : '[[BoardB#Old]]' }]
					: title === 'Target' ? [
						{ revid: 2, timestamp: recent, content: '== Kept ==\nA separate section.' },
						{ revid: 1, timestamp: recent, content: '== Kept ==\nA separate section.\n== Removed ==\nOriginal material.' },
					] : title.startsWith('Talk:') ? undefined : [{ revid: 1, content: '[[Target#Removed]]' }];
				return { data: { query: { pages: [{ title, revisions }] } } };
			},
			postWithToken: async (_token: string, params: MwApiParams, opts: { signal?: AbortSignal }) => {
				writes.push(String(params.title));
				if (params.title === (archive ? 'Failing' : 'Talk:Failing')) {
					writeSignal = opts.signal;
					await waiting.promise;
					// Release the other callback after the rejection has reached the page runner.
					setImmediate(() => release.resolve());
					throw fatal;
				}
				return { data: { edit: { result: 'Success' } } };
			},
		} as unknown as MediaWikiApi;
		const config = { ignorePages: [], archivePages: ['BoardA', 'BoardB'], archiveSubpages: [], archiveTemplates: [] };
		const options = { deniesEdit: () => false };
		await assert.rejects(
			archive ? runArchiveAnchorRepair(api, undefined, config, options) : runAnchorRepair(api, 'Target', config, options),
			(error) => error === fatal,
		);
		assert.deepEqual(writes, [archive ? 'Failing' : 'Talk:Failing']);
		assert.equal(writeSignal?.reason, fatal);
	});
}

test('manual anchor repair applies proven renames even when the revision window is incomplete', async (t) => {
	const now = Date.parse('2026-12-04T03:00:00Z');
	t.mock.method(Date, 'now', () => now);
	const warn = t.mock.method(logger, 'warn', () => {});
	const timestamp = '2026-12-04T02:00:00.000Z';
	const writes: MwApiParams[] = [];
	let historyReads = 0;
	const api = {
		post: (params: MwApiParams) => {
			const reply = (query: Record<string, unknown>) => Promise.resolve({ data: { query } });
			if (params.list === 'backlinks') {
				return reply({ backlinks: [{ title: 'Linker' }] });
			}
			if (params.prop === 'redirects') {
				return reply({ pages: [{ title: 'Target' }] });
			}
			assert.equal(params.prop, 'revisions');
			const title = String(params.titles);
			if (title === 'Target' && params.rvdir === 'older') {
				const offset = historyReads++ * 50;
				assert.ok(historyReads <= 4, 'do not bypass the revision cap to look for guessed renames');
				const revisions = Array.from({ length: 50 }, (_, i) => ({
					revid: 600 - offset - i,
					timestamp,
					content: offset + i === 0 ? '== New title ==' : '== Old title ==',
				}));
				return Promise.resolve({ data: { query: { pages: [{ title, revisions }] }, 'continue': { rvcontinue: String(historyReads) } } });
			}
			const revisions = title === 'Target' ? [{ revid: 600, content: '== New title ==' }]
				: title === 'Linker' ? [{ revid: 777, content: '[[Target#Old title]] [[Target#new TITLE]]' }] : [];
			return reply({ pages: [{ title, revisions }] });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await runAnchorRepair(api, 'Target', {
		ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [],
	}, { deniesEdit: () => false, checkpointSite: 'qiuwen' });
	assert.deepEqual(writes.map(({ title, baserevid, text }) => [title, baserevid, text]), [
		['Linker', 777, '[[Target#New_title]] [[Target#new TITLE]]'],
	]);
	assert.equal(historyReads, 4);
	assert.match(String(warn.mock.calls[0]?.arguments[0]), /\[\[Target\]\].*仅处理已确认的变更/u);
});

test('a checkpointed target continues beyond 200 revisions unless the run budget expires', async () => {
	const baseline = '2026-12-03T00:59:00.000Z';
	const since = '2026-12-03T01:00:00.000Z';
	const newer = '2026-12-03T01:01:00.000Z';
	for (const stopAtFourPages of [false, true]) {
		let reads = 0;
		const api = {
			post: (params: MwApiParams) => {
				assert.equal(params.rvdir, 'older');
				if (++reads === 5) {
					return Promise.resolve({ data: { query: { pages: [{ revisions: [
						{ revid: 20, timestamp: baseline, content: '== Test old ==' },
					] }] } } });
				}
				const revisions = Array.from({ length: 50 }, (_, i) => ({
					revid: 251 - (reads - 1) * 50 - i, timestamp: newer, content: '== Test new ==',
				}));
				return Promise.resolve({ data: {
					query: { pages: [{ revisions }] }, 'continue': { rvcontinue: String(reads) },
				} });
			},
		} as unknown as MediaWikiApi;
		const result = await computePageAnchorState(api, 'Target', since, undefined, () => !stopAtFourPages || reads < 4);
		assert.equal(reads, stopAtFourPages ? 4 : 5);
		assert.equal(result.historyTruncated, stopAtFourPages);
		assert.deepEqual(result.renameMap, new Map(stopAtFourPages ? [] : [ ['Test_old', 'Test_new'] ]));
	}
});

test('equally close heading candidates stay unresolved independent of heading order', () => {
	for (const headings of ['== 玩法一 ==\n== 玩法二 ==', '== 玩法二 ==\n== 玩法一 ==']) {
		const changes = detectSectionChanges(extractAnchors('== 玩法 =='), extractAnchors(headings));
		assert.deepEqual([...changes.renames], [ ['玩法', null] ]);
		assert.deepEqual(changes.removed, ['玩法']);
	}
	const changes = detectSectionChanges(extractAnchors('== 玩法一 ==\n== 玩法二 =='), extractAnchors('== 玩法 =='));
	assert.deepEqual([...changes.renames], [ ['玩法一', null], ['玩法二', null] ]);
});

test('a split at the end of a rename chain only adds a broken anchor notice', async () => {
	const writes: MwApiParams[] = [];
	const oldLink = '[[Target#旧章节]]';
	const api = {
		post: (params: MwApiParams) => {
			if (params.list === 'backlinks') {
				return Promise.resolve({ data: { query: { backlinks: [{ title: 'Linker' }] } } });
			}
			if (params.prop === 'redirects') {
				return Promise.resolve({ data: { query: { pages: [{ title: params.titles }] } } });
			}
			assert.equal(params.prop, 'revisions');
			const title = String(params.titles);
			const timestamp = new Date().toISOString();
			const revisions = title === 'Target' ? [
				{ revid: 3, timestamp, content: '== 旧章节名一 ==\n== 旧章节名二 ==' },
				{ revid: 2, timestamp, content: '== 旧章节名 ==' },
				{ revid: 1, timestamp, content: '== 旧章节 ==' },
			] : title === 'Linker' ? [{ revid: 4, content: oldLink }] : undefined;
			return Promise.resolve({ data: { query: { pages: [{ title, revisions }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;

	await runAnchorRepair(api, 'Target', { ignorePages: [], archivePages: [], archiveSubpages: [], archiveTemplates: [] }, { deniesEdit: () => false });
	assert.deepEqual(writes.map(({ title }) => title), ['Talk:Linker']);
	assert.ok(String(writes[0].text).includes(oldLink));
});

test('anchor config defaults only when the API confirms that its page is missing', async () => {
	const mock = (data: object) => ({
		post: () => Promise.resolve({ data }),
	} as unknown as MediaWikiApi);
	const options = { defaultArchiveTemplates: ['Template:Archive'] };
	const page = (content?: string) => mock({ query: { pages: [{ revisions: [{ content }] }] } });
	const missing = await loadFixAnchorConfig(mock({ query: { pages: [{ missing: true }] } }), options);
	assert.deepEqual(missing, { archiveTemplates: ['Template:Archive'], archivePages: [], archiveSubpages: [], ignorePages: [] });
	const valid = await loadFixAnchorConfig(page('{"ignorePages":["Keep"],"archiveSubpages":["","Archive"]}'), options);
	assert.deepEqual(valid.ignorePages, ['Keep']);
	assert.deepEqual(valid.archiveSubpages, ['Archive']);
	for (const api of [mock({}), mock({ warnings: {}, query: { pages: [{ missing: true }] } }), page(), page(''), page('{'), page('null'), page('{"ignorePages":"Keep"}'), page('{"ignorePages":[42]}')]) {
		await assert.rejects(loadFixAnchorConfig(api, options), /锚点配置/);
	}
	const transport = { post: () => Promise.reject(new Error('transport unavailable')) } as unknown as MediaWikiApi;
	await assert.rejects(loadFixAnchorConfig(transport, options), /transport unavailable/);
});
