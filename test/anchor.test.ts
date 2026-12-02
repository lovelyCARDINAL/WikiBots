import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { load } from 'cheerio';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { isArchiveSubpagePath, runArchiveAnchorRepair } from '#lib/wiki/anchor/archive.ts';
import { buildFuzzyAnchorMap, extractAnchors, reduceSectionTitle, rewriteAnchorLinks } from '#lib/wiki/anchor/index.ts';
import { runAnchorRepair } from '#lib/wiki/anchor/repair.ts';
import { createVariantRenameResolver } from '#lib/wiki/anchor/variant.ts';
import {
	computePageAnchorState, getBacklinks, getRequestedAnchorPage, getTargetLinks, resolveHistoricalRenames, saveTalkPage,
} from '#lib/wiki/anchor/wiki.ts';
import { MOEGIRL_SKIP_NAMESPACES } from '#moegirl/anchor/config.ts';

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
	const oldTime = new Date(Date.now() - 60 * 60 * 1000).toISOString();
	const newTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
	let checkpointWrites = 0;
	t.mock.method(globalThis, 'fetch', (input: string, init: NonNullable<Parameters<typeof fetch>[1]>) => {
		assert.ok(input.endsWith('/contents/data/time-moegirl.json'));
		if (init.method === 'PUT') {
			checkpointWrites++;
			return Response.json({});
		}
		assert.equal(init.method, 'GET');
		return Response.json({
			type: 'file', sha: 'test-sha', encoding: 'base64', content: Buffer.from('{}').toString('base64'),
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
				return json({ query: { recentchanges: [{ title: 'Module:Example' }, { title: 'User talk:Example' }] } });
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
	await runAnchorRepair(api, undefined, config, { skipNamespaces: MOEGIRL_SKIP_NAMESPACES, deniesEdit: () => false });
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

test('talk notice writes require the read revision or create a new page without overwriting it', async () => {
	const writes: FormData[] = [];
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		const form = await input.formData();
		if (form.get('action') === 'query') {
			assert.equal(form.get('meta'), 'userinfo');
			return json({ query: { userinfo: { rights: ['edit'] } } });
		}
		assert.equal(form.get('action'), 'edit');
		writes.push(form);
		return json({ edit: { result: 'Success' } });
	});
	await saveTalkPage(api, 'Talk:Example', { content: '', addedCount: 0, removedCount: 1, templateRemoved: true }, 42);
	await saveTalkPage(api, 'Talk:New', { content: '{{Broken anchors}}', addedCount: 1, removedCount: 0, templateRemoved: false });

	assert.equal(writes.length, 2);
	assert.equal(writes[0].get('baserevid'), '42');
	assert.equal(writes[0].get('text'), '');
	assert.ok(writes[0].has('nocreate'));
	assert.ok(!writes[0].has('createonly'));
	assert.ok(writes[1].has('createonly'));
	assert.ok(!writes[1].has('nocreate'));
});

test('talk notice cleanup deletes blank talk pages when permitted and falls back to blanking if denied', async () => {
	const deleteCalls: FormData[] = [];
	const adminApi = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		const form = await input.formData();
		if (form.get('action') === 'query') {
			return json({ query: { userinfo: { rights: ['edit', 'delete'] } } });
		}
		deleteCalls.push(form);
		return form.get('action') === 'delete'
			? json({ 'delete': { title: form.get('title'), logid: 1 } })
			: json({ edit: { result: 'Success' } });
	});
	await saveTalkPage(adminApi, 'Talk:Blanked', { content: '  \n', addedCount: 0, removedCount: 1, templateRemoved: true }, 42, { tags: 'Bot' });
	await saveTalkPage(adminApi, 'Talk:Remaining', { content: '== 讨论 ==\n', addedCount: 0, removedCount: 1, templateRemoved: true }, 43, { tags: 'Bot' });
	assert.equal(deleteCalls.length, 2);
	assert.equal(deleteCalls[0].get('action'), 'delete');
	assert.equal(deleteCalls[0].get('title'), 'Talk:Blanked');
	assert.equal(deleteCalls[0].get('tags'), 'Bot');
	assert.equal(deleteCalls[1].get('action'), 'edit');
	assert.equal(String(deleteCalls[1].get('text')).replace(/\r\n/g, '\n'), '== 讨论 ==\n');

	const fallbackCalls: FormData[] = [];
	const deniedApi = client(async (input) => {
		assert.ok(input instanceof Request);
		if (input.method === 'GET') {
			return json({ query: { tokens: { csrftoken: 'test-token' } } });
		}
		const form = await input.formData();
		if (form.get('action') === 'query') {
			return json({ query: { userinfo: { rights: ['edit', 'delete'] } } });
		}
		fallbackCalls.push(form);
		if (form.get('action') === 'delete') {
			return json({ error: { code: 'permissiondenied', info: 'Cannot delete' } });
		}
		return json({ edit: { result: 'Success' } });
	});
	await saveTalkPage(deniedApi, 'Talk:Protected', { content: '', addedCount: 0, removedCount: 1, templateRemoved: true }, 44);
	assert.deepEqual(fallbackCalls.map((f) => f.get('action')), ['delete', 'edit']);
	assert.equal(fallbackCalls[1].get('baserevid'), '44');
	assert.equal(fallbackCalls[1].get('text'), '');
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
