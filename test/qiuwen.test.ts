import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { extractAnchors } from '#lib/wiki/anchor/index.ts';
import { saveTalkPage } from '#lib/wiki/anchor/wiki.ts';
import { processSingleNoteTAPage, updateConversionReport } from '#lib/wiki/language-conversion/report.ts';
import { QIUWEN_ANCHOR_OPTIONS } from '#qiuwen/anchor/config.ts';
import {
	applyRedirectEdits,
	extractSoftCategoryRedirect,
	updatePageCategories,
} from '#qiuwen/category/redirectFix.ts';
import { replaceSpecialCharacters } from '#qiuwen/clean/invisibleCharacter.ts';
import { buildNoBotsRegex, fetchConfigJson, withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

function json(data: object): Response {
	return Response.json(data, { headers: { 'retry-after': '0' } });
}

function client(fetch: typeof globalThis.fetch): BotMediaWikiApi {
	return new BotMediaWikiApi({ baseURL: 'https://www.qiuwenbaike.cn/api.php', fexiosConfigs: { fetch } });
}

describe('qiuwen tasks', () => {
	it('withBotSummary prepends [Bot] prefix once and buildNoBotsRegex matches opt-outs', () => {
		assert.equal(withBotSummary('移除不可见字符'), '[Bot] 移除不可见字符');
		assert.equal(withBotSummary('[Bot] 已存在前缀'), '[Bot] 已存在前缀');

		const defaultMatcher = buildNoBotsRegex(undefined);
		assert.equal(defaultMatcher.test('{{Nobots}}'), true);
		assert.equal(defaultMatcher.test('{{Bots|deny=all}}'), true);
		assert.equal(defaultMatcher.test('{{Bots|deny=OtherBot}}'), false);

		const namedMatcher = buildNoBotsRegex('QiuwenBot');
		assert.equal(namedMatcher.test('{{Bots|deny=Foo,QiuwenBot}}'), true);
		assert.equal(namedMatcher.test('{{Bots|deny=OtherBot}}'), false);
	});

	it('fetchConfigJson falls back when config page is missing', async () => {
		const api = client(() => Promise.resolve(json({
			query: { pages: { '-1': { ns: 2, title: 'User:星海/Bot/invisibleCharacter.json', missing: true } } },
		})));
		const fallback = { '180e': [123] };
		assert.deepEqual(await fetchConfigJson(api, 'User:星海/Bot/invisibleCharacter.json', fallback), fallback);
	});

	it('replaceSpecialCharacters strips zero-width characters while honoring page exceptions', () => {
		const input = '甲\u200B乙\u180E丙\u3164丁\uFEFF';
		assert.equal(replaceSpecialCharacters(input, 1, {}), '甲乙丙丁');
		assert.equal(replaceSpecialCharacters(input, 2, { '180e': [2] }), '甲乙\u180E丙丁');
		assert.equal(replaceSpecialCharacters(input, 3, { 3164: [3] }), '甲乙丙\u3164丁');
	});

	it('extractSoftCategoryRedirect parses zhwiki/Qiuwen category redirect templates and updates categories without Bot tag', async () => {
		assert.equal(extractSoftCategoryRedirect('{{分类重定向|目标分类}}'), '目标分类');
		assert.equal(extractSoftCategoryRedirect('{{Category redirect|Category:Target category}}'), 'Target category');
		assert.equal(extractSoftCategoryRedirect('{{Cr|目標分類}}'), '目標分類');
		assert.equal(extractSoftCategoryRedirect('普通分类页'), undefined);

		useQiuwenParser();
		assert.equal(Parser.normalizeTitle('QW:首页').title, 'Project:首页');
		const root = Parser.parse('[[Category:旧分类|A]]\n[[Category:另一分类]]');
		updatePageCategories(root, '新分类', new Set(['旧分类', '舊分類']));
		assert.equal(root.toString(), '[[Category:新分类|A]]\n[[Category:另一分类]]');

		const posted: MwApiParams[] = [];
		const mockApi = {
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;

		await applyRedirectEdits(mockApi, {
			42: { content: '[[Category:新分类]]', summary: '修复分类重定向：[[Cat:旧分类]] → [[Cat:新分类]]' },
		});
		assert.equal(posted.length, 1);
		assert.equal('tags' in posted[0], false);
		assert.equal(posted[0].summary, '[Bot] 修复分类重定向：[[Cat:旧分类]] → [[Cat:新分类]]');
	});

	it('extractAnchors supports Qiuwen multi-arg {{Anchor}}/{{Anchors}}/{{錨點}} and saveTalkPage omits tags with [Bot] summary', async () => {
		useQiuwenParser();
		const { all } = extractAnchors('== 章节 ==\n{{Anchor|a1|a2}}\n{{Anchors|b1}}\n{{錨點|c1|c2}}', QIUWEN_ANCHOR_OPTIONS);
		assert.deepEqual([...all], ['章节', 'a1', 'a2', 'b1', 'c1', 'c2']);

		const posted: MwApiParams[] = [];
		const mockApi = {
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;

		await saveTalkPage(mockApi, 'Talk:测试', {
			content: '',
			addedCount: 0,
			removedCount: 1,
			templateRemoved: true,
		}, 99, { formatSummary: withBotSummary });
		assert.equal(posted.length, 1);
		assert.equal('tags' in posted[0], false);
		assert.equal(posted[0].summary, '[Bot] 失效锚点已全部修复，移除{{Broken anchors}}提醒');
		assert.equal(posted[0].baserevid, 99);
	});

	it('language-conversion report creates missing report pages without categories and prefixes [Bot] without tags', async () => {
		const posted: MwApiParams[] = [];
		const mockApi = {
			post: () => Promise.resolve({
				data: {
					query: {
						pages: {
							'-1': { title: 'User:星海/Bot/字词转换处理报告/各页面包含字词', missing: true },
						},
					},
				},
			}),
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;

		await updateConversionReport(
			mockApi,
			'User:星海/Bot/字词转换处理报告/各页面包含字词',
			'{| class="wikitable"\n|}',
			'公共转换组各页面包含字词：总计 0 个公共转换组页面。',
			'0个公共转换组页面',
			{
				introPrefix: '机器人',
				categories: [],
				allowCreate: true,
				tags: null,
				formatSummary: withBotSummary,
			},
		);

		assert.equal(posted.length, 1);
		assert.equal('tags' in posted[0], false);
		assert.equal(posted[0].createonly, true);
		assert.equal(posted[0].summary, '[Bot] 0个公共转换组页面');
		assert.equal(String(posted[0].text).includes('[[Category:'), false);
	});

	it('processSingleNoteTAPage edits article and talk page with [Bot] prefix and no tags', async () => {
		const posted: MwApiParams[] = [];
		const mockApi = {
			post: () => Promise.resolve({
				data: {
					query: {
						pages: {
							'-1': { title: 'Talk:测试条目', missing: true },
						},
					},
				},
			}),
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;

		await processSingleNoteTAPage(
			mockApi,
			{
				title: '测试条目',
				revisions: [{ revid: 100, content: '{{NoteTA|G1=电玩|G2=MissingGroup}}' }],
			},
			{ IT: [] },
			{ 电玩: 'IT' },
			new Set(),
			null,
			['Template:NoteTA'],
			{
				noBotsRegex: buildNoBotsRegex(),
				tags: null,
				formatSummary: withBotSummary,
			},
		);

		assert.equal(posted.length, 2);
		for (const call of posted) {
			assert.equal('tags' in call, false);
			assert.equal(String(call.summary).startsWith('[Bot] '), true);
		}
		assert.equal(posted[0].title, '测试条目');
		assert.equal(posted[1].title, 'Talk:测试条目');
	});
});
