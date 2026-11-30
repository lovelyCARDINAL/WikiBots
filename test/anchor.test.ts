import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isArchiveSubpagePath } from '../src/Clean/fixArchiveAnchor.ts';
import { buildFuzzyAnchorMap, extractAnchors, reduceSectionTitle, rewriteAnchorLinks } from '../src/utils/anchor/index.ts';
import {
	computePageAnchorState, getBacklinks, getRequestedAnchorPage, getTargetLinks, resolveHistoricalRenames, resolveVariantRenames, saveTalkPage,
} from '../src/utils/anchor/wiki.ts';
import { BotMediaWikiApi } from '../src/utils/core/mediaWikiApi.ts';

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

test('resolveVariantRenames matches zh-hant/zh-hans/mixed anchors in one parse call, reuses cache, and skips non-Han or ambiguous anchors', async () => {
	const dict: Record<string, string> = {
		活动解锁歌曲: '活动解锁歌曲',
		活動解鎖歌曲: '活动解锁歌曲',
		樂曲列表: '乐曲列表',
		乐曲列表: '乐曲列表',
		'歌曲（Special）': '歌曲（Special）',
		'歌曲(Special)': '歌曲(Special)',
		舊章節: '旧章节',
		旧章節: '旧章节',
	};

	let parseCalls = 0;
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		const form = await input.formData();
		assert.equal(form.get('action'), 'parse');
		assert.equal(form.get('variant'), 'zh-hans');
		parseCalls++;

		const text = String(form.get('text') || '');
		const rendered = text.replace(/<span id="(wbv-\d+)">([^<]*)<\/span>/g, (_, id: string, raw: string) => {
			const unescaped = raw
				.replaceAll('&#91;', '[')
				.replaceAll('&#93;', ']')
				.replaceAll('&amp;', '&');
			return `<span id="${id}">${dict[unescaped] ?? unescaped}</span>`;
		});
		return json({ parse: { text: `<div class="mw-parser-output">${rendered}</div>` } });
	});

	const cache = new Map<string, string>();

	// Non-Han anchors trigger 0 API calls.
	const nonHan = await resolveVariantRenames(api, new Set(['English_Section']), new Set(['English_section']), cache);
	assert.equal(nonHan.size, 0);
	assert.equal(parseCalls, 0);

	// Resolves Traditional -> Simplified, Simplified -> Traditional, and punctuation+variant in 1 call;
	// skips ambiguous collision where both '舊章節' and '旧章節' convert to '旧章节'.
	const finalAnchors = new Set(['活动解锁歌曲', '樂曲列表', '歌曲（Special）', '舊章節', '旧章節']);
	const missing = new Set(['活動解鎖歌曲', '乐曲列表', '歌曲(Special)', '旧章节']);
	const resolved = await resolveVariantRenames(api, missing, finalAnchors, cache);

	assert.equal(parseCalls, 1);
	assert.equal(resolved.get('活動解鎖歌曲'), '活动解锁歌曲');
	assert.equal(resolved.get('乐曲列表'), '樂曲列表');
	assert.equal(resolved.get('歌曲(Special)'), '歌曲（Special）');
	assert.equal(resolved.has('旧章节'), false);

	// Reusing cache for the same anchors triggers 0 additional API calls.
	const cachedResolved = await resolveVariantRenames(api, new Set(['活動解鎖歌曲']), finalAnchors, cache);
	assert.equal(parseCalls, 1);
	assert.equal(cachedResolved.get('活動解鎖歌曲'), '活动解锁歌曲');
});

test('resolveVariantRenames coalesces concurrent calls and escapes magic words/wikitext', async () => {
	let parseCalls = 0;
	let sentText = '';
	const api = client(async (input) => {
		assert.ok(input instanceof Request);
		const form = await input.formData();
		parseCalls++;
		sentText = String(form.get('text') || '');
		const rendered = sentText.replace(/<span id="(wbv-\d+)">([^<]*)<\/span>/g, (_, id: string, raw: string) => {
			const unescaped = raw
				.replaceAll('&#95;', '_')
				.replaceAll('&#91;', '[')
				.replaceAll('&#93;', ']')
				.replaceAll('繁', '简');
			return `<span id="${id}">${unescaped}</span>`;
		});
		return json({ parse: { text: `<div class="mw-parser-output">${rendered}</div>` } });
	});

	const cache = new Map<string, string>();
	const finalAnchors = new Set(['__NOTOC__[简]']);
	const missing = new Set(['__NOTOC__[繁]']);
	const [res1, res2] = await Promise.all([
		resolveVariantRenames(api, missing, finalAnchors, cache),
		resolveVariantRenames(api, missing, finalAnchors, cache),
	]);

	assert.equal(parseCalls, 1);
	assert.match(sentText, /&#95;&#95;NOTOC&#95;&#95;&#91;繁&#93;/);
	assert.equal(res1.get('__NOTOC__[繁]'), '__NOTOC__[简]');
	assert.equal(res2.get('__NOTOC__[繁]'), '__NOTOC__[简]');
});
