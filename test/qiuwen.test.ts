import assert from 'node:assert/strict';
import process from 'node:process';
import { describe, it } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { runArchiveAnchorRepair } from '#lib/wiki/anchor/archive.ts';
import { extractAnchors, findBrokenAnchorLinks, rewriteAnchorLinks, scanSectionLinks } from '#lib/wiki/anchor/index.ts';
import { runAnchorRepair } from '#lib/wiki/anchor/repair.ts';
import { isEditableAnchorPage, saveTalkPage } from '#lib/wiki/anchor/wiki.ts';
import { deniesBotEdit as pageDeniesBotEdit } from '#lib/wiki/bots.ts';
import { updatePageCategories } from '#lib/wiki/categories.ts';
import { queueCategoryRedirectEdit, type CategoryRedirectEdit } from '#lib/wiki/categoryRedirectEdits.ts';
import { buildConversionAliases } from '#lib/wiki/language-conversion/collect.ts';
import {
	normalizeConversionRule,
	parseLuaCGroup,
	parseSystemConversionTable,
	processNoteTAArticle,
} from '#lib/wiki/language-conversion/helpers.ts';
import { processSingleNoteTAPage, updateConversionReport } from '#lib/wiki/language-conversion/report.ts';
import { QIUWEN_ANCHOR_OPTIONS, QIUWEN_SECTION_LINK_TEMPLATES, QIUWEN_SKIP_NAMESPACES } from '#qiuwen/lib/anchor-config.ts';
import { deniesBotEdit, fetchConfigJson, withBotSummary, withG5DeleteReason } from '#qiuwen/lib/bot.ts';
import {
	applyRedirectEdits,
	createQiuwenCategoryRedirectRewrite,
	extractSoftCategoryRedirect,
	updateQiuwenTemplates,
} from '#qiuwen/lib/category-redirect-rules.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

function json(data: object): Response {
	return Response.json(data, { headers: { 'retry-after': '0' } });
}

function client(fetch: typeof globalThis.fetch): BotMediaWikiApi {
	return new BotMediaWikiApi({ baseURL: 'https://www.qiuwenbaike.cn/api.php', fexiosConfigs: { fetch } });
}

describe('qiuwen tasks', () => {
	it('withBotSummary prepends [Bot] prefix once and bot opt-outs match complete names and notification types', () => {
		assert.equal(withBotSummary('迁移分类'), '[Bot] 迁移分类');
		assert.equal(withBotSummary('[Bot] 已存在前缀'), '[Bot] 已存在前缀');

		assert.equal(deniesBotEdit('{{Nobots|reason=维护中}}'), true);
		assert.equal(deniesBotEdit('{{Bots|deny=all|reason=维护中}}'), true);
		assert.equal(deniesBotEdit('{{Bots|allow=none}}'), true);
		assert.equal(deniesBotEdit('{{Bots|allow=OtherBot}}'), true);
		assert.equal(deniesBotEdit('{{Bots|allow=OtherBot, Hoshimi-bot}}'), false);
		assert.equal(deniesBotEdit('{{Bots|deny=OtherBot, hoshimi-bot|reason=维护中}}'), true);
		assert.equal(deniesBotEdit('{{Bots|deny=NotHoshimi-bot}}'), false);
		assert.equal(deniesBotEdit('<!-- {{Nobots}} --><nowiki>{{Bots|deny=all}}</nowiki>'), false);
		assert.equal(deniesBotEdit('{{Bots|optout=all}}'), false);
		assert.equal(deniesBotEdit('{{Bots|optout=all}}', true), true);
		assert.equal(pageDeniesBotEdit('{{Bots|optout=other,fileInfo}}', '机娘星海酱', 'fileInfo'), true);
	});

	it('fetchConfigJson falls back when config page is missing', async () => {
		const api = client(() => Promise.resolve(json({
			query: { pages: { '-1': { ns: 2, title: 'User:星海/Bot/nulleditInCategory.json', missing: true } } },
		})));
		const fallback = ['示例分类'];
		assert.deepEqual(await fetchConfigJson(api, 'User:星海/Bot/nulleditInCategory.json', fallback), fallback);
	});

	it('extractSoftCategoryRedirect parses zhwiki/Qiuwen category redirect templates and updates categories without Bot tag', async () => {
		for (const name of ['分类重定向', '分類重定向', '分类重新导向', '分类重新導向', '分類重新导向', '分類重新導向']) {
			assert.equal(extractSoftCategoryRedirect(`{{${name}|目标分类}}`), '目标分类');
		}
		assert.equal(extractSoftCategoryRedirect('{{Category redirect|Category:Target category}}'), 'Target category');
		assert.equal(extractSoftCategoryRedirect('{{Cr|目標分類}}'), '目標分類');
		assert.equal(extractSoftCategoryRedirect('{{CR|Help:目标}}'), undefined);
		assert.equal(extractSoftCategoryRedirect('{{CR|Category:目标#章节}}'), undefined);
		assert.equal(extractSoftCategoryRedirect('普通分类页'), undefined);

		useQiuwenParser();
		assert.equal(Parser.normalizeTitle('QW:首页').getTitle(), 'Project:首页');
		const root = Parser.parse('[[Category:旧分类|A]]\n[[Category:另一分类]]');
		updatePageCategories(root, '新分类', new Set(['旧分类', '舊分類']));
		assert.equal(root.toString(), '[[Category:新分类|A]]\n[[Category:另一分类]]');
		const withTarget = Parser.parse('[[Category:新分类]]\n[[Category:旧分类|A]]');
		updatePageCategories(withTarget, '新分类', new Set(['旧分类', '新分类']));
		assert.equal(withTarget.toString(), '[[Category:新分类|A]]\n');

		const posted: MwApiParams[] = [];
		const mockApi = {
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;

		await applyRedirectEdits(mockApi, {
			42: {
				content: '[[Category:新分类]]',
				revid: 99,
				rewrites: [{ linkDiff: '[[Cat:旧分类]] → [[Cat:新分类]]', apply: () => {} }],
			},
		});
		assert.equal(posted.length, 1);
		assert.equal('tags' in posted[0], false);
		assert.equal(posted[0].summary, '[Bot] 修复分类重定向：[[Cat:旧分类]] → [[Cat:新分类]]');
		assert.equal(posted[0].baserevid, 99);
	});

	it('warns for protected category members without retrying and still fails on mixed errors', async (t) => {
		const { exitCode } = process;
		t.after(() => {
			process.exitCode = exitCode;
		});
		process.exitCode = undefined;
		const warnings = t.mock.method(console, 'warn', () => {});
		const errors = t.mock.method(console, 'error', () => {});
		const attempted: string[] = [];
		const api = {
			postWithToken: (_token: string, { pageid }: MwApiParams) => {
				const id = String(pageid);
				attempted.push(id);
				const codes = id === '1' ? ['protectedpage'] : id === '2' ? ['cascadeprotected']
					: id === '4' ? ['protectedpage', 'assertbotfailed'] : [];
				return Promise.resolve({ data: codes.length
					? { errors: codes.map((code) => ({ code, text: code })) }
					: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		const pending: CategoryRedirectEdit = {
			content: '[[Category:新分类]]',
			revid: 99,
			rewrites: [{ linkDiff: '[[Cat:旧分类]] → [[Cat:新分类]]', apply: () => {} }],
		};
		await applyRedirectEdits(api, { 1: pending, 2: pending, 3: pending });
		assert.deepEqual(attempted, ['1', '2', '3']);
		assert.match(String(warnings.mock.calls[0]?.arguments[0]), /qiuwen 1.*protectedpage/);
		assert.match(String(warnings.mock.calls[1]?.arguments[0]), /qiuwen 2.*cascadeprotected/);
		assert.equal(process.exitCode, undefined);
		await applyRedirectEdits(api, { 4: pending, 5: pending });
		assert.deepEqual(attempted, ['1', '2', '3', '4', '5']);
		assert.equal(warnings.mock.callCount(), 2);
		assert.match(String(errors.mock.calls[0]?.arguments[0]), /qiuwen 4/);
		assert.equal(process.exitCode, 1);
	});

	it('updates category-valued Qiuwen template parameters while preserving formatting', () => {
		useQiuwenParser();
		const root = Parser.parse(`{{Year by category
|m=1
|c=8
|d=3
|y=0
|cat=日本
|sortkey=Japan
|parent=19世纪各年日本
|subcat=1830年各国
}}
{{依分類劃分的年份|parent = 19世紀各年日本 |subcat=已规范分类}}
{{依分類劃分的世紀|parent=19世纪_各年_日本|subcat=不相关分类}}
{{Cat nav 10years|19世纪各年日本|2020}}
{{Cat nav 10years|parent=19世纪各年日本|1=19世纪各年日本|year=2020}}
{{Stub category|category=19世纪各年日本}}
{{Stub Category|category = 19世紀各年日本}}
{{Category2|19世纪各年日本|排序键}}
{{Cat2|19世纪各年日本}}
{{Popcat|19世纪各年日本}}
{{Popcat}}
{{Other template|parent=19世纪各年日本|subcat=1830年各国|category=19世纪各年日本|1=19世纪各年日本}}`);
		updateQiuwenTemplates(root, '19世纪各年日本（新）', new Set(['19世纪各年日本', '19世紀各年日本', '19世纪_各年_日本']));
		updateQiuwenTemplates(root, '1830年各国（新）', new Set(['1830年各国']));
		updateQiuwenTemplates(root, '已规范分类', new Set(['已规范分类']));
		assert.equal(root.toString(), `{{Year by category
|m=1
|c=8
|d=3
|y=0
|cat=日本
|sortkey=Japan
|parent=19世纪各年日本（新）
|subcat=1830年各国（新）
}}
{{依分類劃分的年份|parent = 19世纪各年日本（新） |subcat=已规范分类}}
{{依分類劃分的世紀|parent=19世纪各年日本（新）|subcat=不相关分类}}
{{Cat nav 10years|19世纪各年日本（新）|2020}}
{{Cat nav 10years|parent=19世纪各年日本（新）|1=19世纪各年日本|year=2020}}
{{Stub category|category=19世纪各年日本（新）}}
{{Stub Category|category = 19世纪各年日本（新）}}
{{Category2|19世纪各年日本（新）|排序键}}
{{Cat2|19世纪各年日本（新）}}
{{Popcat|19世纪各年日本（新）}}
{{Popcat}}
{{Other template|parent=19世纪各年日本|subcat=1830年各国|category=19世纪各年日本|1=19世纪各年日本}}`);
	});

	it('ignores shadowed duplicate parameters in Qiuwen templates', () => {
		useQiuwenParser();
		const root = Parser.parse('{{Category2|1=旧分类|1=实际分类}} {{Year by category|parent=旧分类|parent=实际分类}}');
		updateQiuwenTemplates(root, '新分类', new Set(['旧分类']));
		assert.equal(root.toString(), '{{Category2|1=旧分类|1=实际分类}} {{Year by category|parent=旧分类|parent=实际分类}}');
	});

	it('skips nested Qiuwen templates inside overwritten arguments and unused category fallbacks', () => {
		useQiuwenParser();
		const root = Parser.parse(`{{Category2|1={{Category2|旧分类}}|1=有效分类}}
{{Wrapper|item={{Other|{{Category2|旧分类}}}}|item={{Other|{{Category2|旧分类}}}}}}
{{Cat nav 10years|{{Category2|旧分类}}|2020|parent=有效分类}}
{{Cat nav 10years|{{Category2|旧分类}}|2020}}`);
		updateQiuwenTemplates(root, '新=分类', new Set(['旧分类']));
		assert.equal(root.toString(), `{{Category2|1={{Category2|旧分类}}|1=有效分类}}
{{Wrapper|item={{Other|{{Category2|旧分类}}}}|item={{Other|{{Category2|新{{=}}分类}}}}}}
{{Cat nav 10years|{{Category2|旧分类}}|2020|parent=有效分类}}
{{Cat nav 10years|{{Category2|新{{=}}分类}}|2020}}`);
	});

	it('escapes equals signs in anonymous category parameters and repairs already escaped names', () => {
		useQiuwenParser();
		const root = Parser.parse('{{Category2|旧分类|排序}} {{Cat nav 10years|旧分类|2020}} {{Category2|1=旧分类|2=排序}} {{Stub category|category=旧分类}}');
		updateQiuwenTemplates(root, '甲=乙=丙', new Set(['旧分类']));
		const result = '{{Category2|甲{{=}}乙{{=}}丙|排序}} {{Cat nav 10years|甲{{=}}乙{{=}}丙|2020}} {{Category2|1=甲=乙=丙|2=排序}} {{Stub category|category=甲=乙=丙}}';
		assert.equal(root.toString(), result);
		updateQiuwenTemplates(root, '甲=乙=丙', new Set(['甲=乙=丙']));
		assert.equal(root.toString(), result);

		const reparsed = Parser.parse(result);
		updateQiuwenTemplates(reparsed, '新分类', new Set(['甲=乙=丙']));
		assert.equal(reparsed.toString(), '{{Category2|新分类|排序}} {{Cat nav 10years|新分类|2020}} {{Category2|1=新分类|2=排序}} {{Stub category|category=新分类}}');
	});

	it('treats namespace-like prefixes as part of the category name', () => {
		useQiuwenParser();
		const root = Parser.parse('{{Category2|分类:旧分类}} {{Category2|模板:旧分类}} {{Category2|旧分类}} {{Category2|Category:旧分类}}');
		updateQiuwenTemplates(root, '新分类', new Set(['旧分类', '模板:旧分类']));
		assert.equal(root.toString(), '{{Category2|分类:旧分类}} {{Category2|新分类}} {{Category2|新分类}} {{Category2|Category:旧分类}}');
		updateQiuwenTemplates(root, '其他分类', new Set(['分类:旧分类', 'Category:旧分类']));
		assert.equal(root.toString(), '{{Category2|其他分类}} {{Category2|新分类}} {{Category2|新分类}} {{Category2|其他分类}}');
	});

	it('preserves comments and whitespace when rewriting literal category parameters', () => {
		useQiuwenParser();
		const root = Parser.parse('{{Category2| <!--旧分类-->旧分类<!--末尾--> }} {{Stub category|category = 旧<!--中间-->分类 }} {{Category2|旧{{动态参数}}分类}}');
		updateQiuwenTemplates(root, '𠮷=新分类', new Set(['旧分类', '旧{{动态参数}}分类']));
		assert.equal(root.toString(), '{{Category2| <!--旧分类-->𠮷{{=}}新分类<!--末尾--> }} {{Stub category|category = 𠮷<!--中间-->=新分类 }} {{Category2|旧{{动态参数}}分类}}');
	});

	it('replays category and template fixes on fresh revisions and respects new bot opt-outs', async () => {
		const initialExitCode = process.exitCode;
		const requests: string[] = [];
		const edits: FormData[] = [];
		const latestContent: Record<string, string> = {
			42: '用户新增内容\n{{Category2|旧分类}}\n[[Category:另一旧分类|新排序键]]',
			43: '{{Nobots}}\n[[Category:旧分类]]',
			44: '已由用户修复\n[[Category:新分类]]',
			45: '再次冲突\n[[Category:旧分类]]',
		};
		const api = client(async (input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await input.formData();
			if (body.get('action') === 'query') {
				const pageid = String(body.get('pageids'));
				requests.push(`read ${pageid}`);
				assert.equal(body.get('rvprop'), 'ids|content|contentmodel');
				assert.equal(body.get('rvslots'), 'main');
				return json({ query: { pages: {
					[pageid]: { pageid: Number(pageid), revisions: [{ revid: 200, slots: { main: { content: latestContent[pageid] } } }] },
				} } });
			}
			const pageid = String(body.get('pageid'));
			const base = body.get('baserevid');
			requests.push(`edit ${pageid}@${base}`);
			edits.push(body);
			return base === '99' || pageid === '45'
				? json({ errors: [{ code: 'editconflict', text: 'A newer revision exists' }] })
				: json({ edit: { result: 'Success' } });
		});
		const pending: Record<number, CategoryRedirectEdit> = {};
		for (const pageid of [42, 43, 44, 45, 46]) {
			const member = { pageid, revisions: [{ content: '[[Category:旧分类]]\n[[Category:另一旧分类]]', revid: pageid === 46 ? 101 : 99 }] };
			for (const [source, target] of [ ['旧分类', '新分类'], ['另一旧分类', '另一新分类'] ]) {
				const variants = new Set([source]);
				assert.ok(queueCategoryRedirectEdit(pending, member, {
					linkDiff: `${source} → ${target}`,
					apply(wikitext) {
						updatePageCategories(wikitext, target, variants);
						updateQiuwenTemplates(wikitext, target, variants);
					},
				}));
			}
		}
		await applyRedirectEdits(api, pending);
		assert.deepEqual(requests, [
			'edit 42@99', 'read 42', 'edit 42@200',
			'edit 43@99', 'read 43',
			'edit 44@99', 'read 44',
			'edit 45@99', 'read 45', 'edit 45@200',
			'edit 46@101',
		]);
		assert.equal(String(edits[1].get('text')).replaceAll('\r\n', '\n'), '用户新增内容\n{{Category2|新分类}}\n[[Category:另一新分类|新排序键]]');
		assert.equal(edits[1].get('summary'), '[Bot] 修复分类重定向：旧分类 → 新分类，另一旧分类 → 另一新分类');
		assert.equal(edits[5].get('summary'), '[Bot] 修复分类重定向：旧分类 → 新分类');
		assert.equal(process.exitCode, initialExitCode);
	});

	it('replays both /doc scopes in one edit after a conflict', async () => {
		const title = 'Template:Example/doc';
		const original = '<noinclude>[[Category:旧分类]]</noinclude>\n<includeonly>[[Category:旧分类]]</includeonly>';
		const fresh = original.replace('[[Category:旧分类]]</includeonly>', '[[Category:旧分类|用户排序键]]</includeonly>');
		const submitted: FormData[] = [];
		const api = client(async (request) => {
			assert.ok(request instanceof Request);
			if (request.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await request.formData();
			if (body.get('prop') === 'info') {
				return json({ query: { pages: [{ pageid: 47, title }] } });
			}
			if (body.get('prop') === 'revisions') {
				return json({ query: { pages: [{ pageid: 47, title, revisions: [{ revid: 200, slots: { main: { content: fresh } } }] }] } });
			}
			submitted.push(body);
			return body.get('baserevid') === '99'
				? json({ errors: [{ code: 'editconflict', text: 'A newer revision exists' }] })
				: json({ edit: { result: 'Success' } });
		});
		const edits: Record<number, CategoryRedirectEdit> = {};
		const doc = { pageid: 47, title, ns: 10, revisions: [{ revid: 99, content: original }], keepCategoryLinks: true };
		const rewrite = createQiuwenCategoryRedirectRewrite('Category:旧分类', '新分类', new Set(['旧分类']));
		assert.ok(queueCategoryRedirectEdit(edits, doc, rewrite));
		assert.ok(queueCategoryRedirectEdit(edits, { ...doc, transcludedDoc: true }, rewrite));
		await applyRedirectEdits(api, edits);
		assert.deepEqual(submitted.map((body) => body.get('baserevid')), ['99', '200']);
		assert.equal(submitted[1].get('summary'), '[Bot] 修复分类重定向：[[Cat:旧分类]] → [[Cat:新分类]]');
		assert.equal(String(submitted[1].get('text')).replaceAll('\r\n', '\n'),
			'<noinclude>[[Category:新分类]]</noinclude>\n<includeonly>[[Category:新分类|用户排序键]]</includeonly>');
	});

	it('does not retry a moved documentation page after an edit conflict', async () => {
		const title = 'Template:Example/doc';
		const content = '<includeonly>[[Category:旧分类]]</includeonly>';
		const submitted: FormData[] = [];
		const api = client(async (request) => {
			assert.ok(request instanceof Request);
			if (request.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await request.formData();
			if (body.get('prop') === 'info') {
				return json({ query: { pages: [{ pageid: 47, title }] } });
			}
			if (body.get('prop') === 'revisions') {
				return json({ query: { pages: [{ pageid: 47, title: 'Template:Moved/doc', revisions: [{ revid: 200, slots: { main: { content } } }] }] } });
			}
			submitted.push(body);
			return json({ errors: [{ code: 'editconflict', text: 'A newer revision exists' }] });
		});
		const pending: Record<number, CategoryRedirectEdit> = {};
		const rewrite = createQiuwenCategoryRedirectRewrite('Category:旧分类', '新分类', new Set(['旧分类']));
		assert.ok(queueCategoryRedirectEdit(pending, { pageid: 47, title, ns: 10, revisions: [{ revid: 99, content }], transcludedDoc: true }, rewrite));
		await applyRedirectEdits(api, pending);
		assert.deepEqual(submitted.map((body) => body.get('baserevid')), ['99']);
	});

	it('reselects the Catnav parent using the current page title after an edit conflict', async () => {
		const edits: FormData[] = [];
		const source = '{{Catnav|旧分类|新页名}}';
		const api = client(async (request) => {
			assert.ok(request instanceof Request);
			if (request.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await request.formData();
			if (body.get('prop') === 'info') {
				assert.equal(body.get('pageids'), '42');
				return json({ query: { pages: [{ pageid: 42, title: 'Category:旧页名' }] } });
			}
			if (body.get('action') === 'query') {
				return json({ query: { pages: [{
					pageid: 42, title: 'Category:新页名', revisions: [{ revid: 200, slots: { main: { content: source } } }],
				}] } });
			}
			edits.push(body);
			return edits.length === 1
				? json({ errors: [{ code: 'editconflict', text: 'A newer revision exists' }] })
				: json({ edit: { result: 'Success' } });
		});
		const pending: Record<number, CategoryRedirectEdit> = {};
		const rewrite = createQiuwenCategoryRedirectRewrite('Category:旧分类', '新分类', new Set(['旧分类']));
		assert.ok(queueCategoryRedirectEdit(pending, {
			pageid: 42, title: 'Category:旧页名', revisions: [{ revid: 99, content: '{{Catnav|旧分类|旧页名}}' }],
		}, rewrite));
		await applyRedirectEdits(api, pending);
		assert.deepEqual(edits.map((edit) => [edit.get('baserevid'), edit.get('text')]), [
			['99', '{{Catnav|新分类|旧页名}}'],
			['200', '{{Catnav|新分类|新页名}}'],
		]);
	});

	it('batches title checks only for changed Catnav calls and skips moves with unchanged revisions', async () => {
		const checks: FormData[] = [];
		const writes: FormData[] = [];
		const api = client(async (request) => {
			assert.ok(request instanceof Request);
			if (request.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await request.formData();
			if (body.get('action') === 'query') {
				checks.push(body);
				return json({ query: { pages: {
					42: { pageid: 42, title: 'Category:已经移动', lastrevid: 99 },
					43: { pageid: 43, title: 'Category:原页名', lastrevid: 99 },
				} } });
			}
			writes.push(body);
			return json({ edit: { result: 'Success' } });
		});
		const pending: Record<number, CategoryRedirectEdit> = {};
		const rewrite = createQiuwenCategoryRedirectRewrite('Category:旧分类', '新分类', new Set(['旧分类']));
		for (const [pageid, content] of [
			[42, '{{Catnav|旧分类|原页名}}'],
			[43, '{{Catnav|旧分类|原页名}}'],
			[44, '{{Catnav|不匹配}}\n[[Category:旧分类]]'],
			[45, '{{Asbox|category=旧分类}}'],
		] as const) {
			assert.ok(queueCategoryRedirectEdit(pending, {
				pageid, title: 'Category:原页名', revisions: [{ revid: 99, content }],
			}, rewrite));
		}
		await applyRedirectEdits(api, pending);
		assert.deepEqual(checks.map((body) => [body.get('prop'), body.get('pageids')]), [ ['info', '42|43'] ]);
		assert.deepEqual(writes.map((body) => body.get('pageid')), ['44', '45', '43']);
	});

	it('rewrites and reports Qiuwen section-link aliases, including multiple sections and self-links', () => {
		const original = '{{Slink|目标#旧章节|保留|display=名称}} {{§l||旧章节}}';
		const names = QIUWEN_SECTION_LINK_TEMPLATES;
		assert.deepEqual([...scanSectionLinks(original, '目标', names)], [
			{ title: '目标', anchor: '旧章节' }, { title: '目标', anchor: '保留' }, { title: '目标', anchor: '旧章节' },
		]);
		const titles = new Set(['目标']);
		const mapping = new Map([ ['旧章节', '新章节'] ]);
		assert.equal(rewriteAnchorLinks(original, titles, mapping, true).changed, false);
		assert.equal(rewriteAnchorLinks(original, titles, mapping, true, undefined, { templateNames: names }).content,
			'{{Slink|目标#新章节|保留|display=名称}} {{§l||新章节}}');
		assert.deepEqual(findBrokenAnchorLinks(original, titles, new Set(['旧章节']), true, names),
			['<nowiki>[[目标#旧章节]]</nowiki> 锚点（旧章节）已失效。']);
	});

	it('preserves the written namespace prefix when fixing anchors in links, redirects and section templates', () => {
		useQiuwenParser();
		const titles = new Set(['Project_talk:茶馆/方针']);
		const options = { templateNames: QIUWEN_SECTION_LINK_TEMPLATES };
		const input = '#REDIRECT [[Qiuwen talk:茶馆/方针#Old]]\n'
			+ '[[ :qiuwen_talk:茶馆/方针<!-- #not a fragment -->#Old|讨论]] '
			+ '[[Qiuwen talk:茶馆/方针&#35;Old]] {{Slink|Qiuwen talk:茶馆/方针#Old}}';
		const rename = new Map([ ['Old', 'New'] ]);
		assert.equal(rewriteAnchorLinks(input, titles, rename, false, undefined, options).content,
			'#REDIRECT [[Qiuwen talk:茶馆/方针#New]]\n'
			+ '[[ :qiuwen_talk:茶馆/方针<!-- #not a fragment -->#New|讨论]] '
			+ '[[Qiuwen talk:茶馆/方针#New]] {{Slink|Qiuwen talk:茶馆/方针#New}}');

		const archive = new Map([ ['Old', { title: 'Project_talk:茶馆/存档/方针/2022年08月', anchor: 'Archived' }] ]);
		assert.equal(rewriteAnchorLinks(input, titles, archive, false, undefined, options).content,
			'#REDIRECT [[Qiuwen talk:茶馆/存档/方针/2022年08月#Archived]]\n'
			+ '[[ :qiuwen_talk:茶馆/存档/方针/2022年08月#Archived|讨论]] '
			+ '[[Qiuwen talk:茶馆/存档/方针/2022年08月#Archived]] {{Slink|Qiuwen talk:茶馆/存档/方针/2022年08月#Archived}}');

		const otherNamespace = new Map([ ['Old', { title: 'Talk:其他存档', anchor: 'Archived' }] ]);
		assert.equal(rewriteAnchorLinks('[[Qiuwen talk:茶馆/方针#Old]] {{Slink|Qiuwen talk:茶馆/方针|Old}}',
			titles,
			otherNamespace,
			false,
			undefined,
			options).content,
		'[[Talk:其他存档#Archived]] {{Slink|Talk:其他存档|Archived}}');
	});

	it('only moves a section-link template when its sections share one archive page', () => {
		const names = QIUWEN_SECTION_LINK_TEMPLATES;
		const mapping = new Map([
			['甲', { title: 'Talk:目标/存档', anchor: '甲' }],
			['乙', { title: 'Talk:目标/存档', anchor: '乙' }],
		]);
		const skipped: string[] = [];
		const input = '{{Section|Talk:目标|甲|乙|nopage=yes}} {{Sectionlink|Talk:目标|甲|丙}}';
		const result = rewriteAnchorLinks(input, new Set(['Talk:目标']), mapping, false, undefined, {
			templateNames: names,
			onMixedArchiveTargets: (template) => skipped.push(template),
		});
		assert.equal(result.content, '{{Section|Talk:目标/存档|甲|乙|nopage=yes}} {{Sectionlink|Talk:目标|甲|丙}}');
		assert.deepEqual(skipped, ['{{Sectionlink|Talk:目标|甲|丙}}']);
		assert.equal(
			rewriteAnchorLinks('{{Slink||甲}}', new Set(['Talk:目标']), mapping, true, undefined, { templateNames: names }).content,
			'{{Slink|Talk:目标/存档|甲|nopage=yes}}',
		);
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
		}, 99, { formatSummary: withBotSummary, formatDeleteReason: withG5DeleteReason });
		assert.equal(posted.length, 1);
		assert.equal('tags' in posted[0], false);
		assert.equal(posted[0].summary, '[Bot] 失效锚点已全部修复，移除{{Broken anchors}}提醒');
		assert.equal(posted[0].baserevid, 99);
	});

	it('adds G5 only to actual anchor and NoteTA talk-page deletions', async () => {
		useQiuwenParser();
		const posted: MwApiParams[] = [];
		const api = {
			post: (params: MwApiParams) => Promise.resolve(params.meta === 'userinfo'
				? { data: { query: { userinfo: { rights: ['delete'] } } } }
				: { data: { query: { pages: [{
					title: 'Talk:转换', revisions: [{ revid: 21, content: '{{Unregistered CGroup|OldGroup}}' }],
				}] } } }),
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { 'delete': { title: params.title } } });
			},
		} as unknown as MediaWikiApi;
		const format = { formatSummary: withBotSummary, formatDeleteReason: withG5DeleteReason };

		await saveTalkPage(api, 'Talk:锚点', {
			content: '', addedCount: 0, removedCount: 1, templateRemoved: true,
		}, 15, format);
		await processSingleNoteTAPage(
			api, { title: '转换', revisions: [{ revid: 22, content: '{{NoteTA|G1=IT}}' }] }, { IT: [] }, {}, new Set(['Talk:转换']), null, undefined, { ...format, tags: null, unregisteredTemplate: 'Template:Unregistered CGroup' },
		);
		assert.deepEqual(posted.map(({ action, title, reason }) => [action, title, reason]), [
			['delete', 'Talk:锚点', '[Bot] [[QW:G5|G5]]：失效锚点已全部修复，移除{{Broken anchors}}并删除空白讨论页'],
			['delete', 'Talk:转换', '[Bot] [[QW:G5|G5]]：CGroup已全部修复，移除{{Unregistered CGroup}}并删除空白讨论页'],
		]);
		assert.ok(posted.every((params) => !('tags' in params) && !('summary' in params)));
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
		let talkContent: string | undefined;
		const mockApi = {
			post: () => Promise.resolve({
				data: {
					query: {
						pages: talkContent === undefined
							? [{ title: 'Talk:测试条目', missing: true }]
							: [{ title: 'Talk:测试条目', revisions: [{ revid: 102, content: talkContent }] }],
					},
				},
			}),
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		const noteTAOptions = {
			deniesEdit: deniesBotEdit,
			tags: null,
			formatSummary: withBotSummary,
			formatDeleteReason: withG5DeleteReason,
			unregisteredTemplate: 'Template:Unregistered CGroup',
		};

		const inspectArticle = (content: string, earlierNotices = new Set<string>()): Promise<void> => processSingleNoteTAPage(
			mockApi,
			{ title: '测试条目', revisions: [{ revid: 100, content }] },
			{ IT: [] },
			{ 电玩: 'IT' },
			earlierNotices,
			null,
			['Template:NoteTA'],
			noteTAOptions,
		);
		await inspectArticle('{{NoteTA|G1=电玩|G2=MissingGroup}}');

		assert.equal(posted.length, 2);
		for (const call of posted) {
			assert.equal('tags' in call, false);
			assert.equal(String(call.summary).startsWith('[Bot] '), true);
			assert.equal(String(call.summary).includes('[[QW:G5|G5]]'), false);
		}
		assert.equal(posted[0].title, '测试条目');
		assert.equal(posted[1].title, 'Talk:测试条目');
		assert.equal(posted[1].text, '{{Unregistered CGroup|MissingGroup}}');

		talkContent = '{{Unregistered_CGroup|OldGroup}}\n讨论内容';
		const earlierNotice = new Set(['Talk:测试条目']);
		await inspectArticle('{{NoteTA|G1=NewGroup}}', earlierNotice);
		assert.equal(posted[2].text, '{{Unregistered CGroup|NewGroup}}\n讨论内容');
		assert.equal(posted[2].baserevid, 102);

		talkContent = String(posted[2].text);
		await inspectArticle('{{NoteTA|G1=IT}}', earlierNotice);
		assert.equal(posted[3].text, '讨论内容');
		assert.equal(posted[3].summary, '[Bot] 移除{{Unregistered CGroup}}');
	});

	it('repairs a mixed-script CGroup before updating its unregistered notice', async () => {
		const posted: MwApiParams[] = [];
		const mockApi = {
			post: (params: MwApiParams) => {
				if (params.action === 'parse') {
					assert.equal(params.variant, 'zh-hans');
					assert.equal(params.text, '<div data-idx="0">美国總統</div>\n<div data-idx="1">未登記</div>');
					return Promise.resolve({ data: { parse: { text: '<div data-idx="0">美国总统</div><div data-idx="1">未登记</div>' } } });
				}
				assert.equal(params.titles, 'Talk:测试条目');
				return Promise.resolve({ data: { query: { pages: [{
					title: 'Talk:测试条目',
					revisions: [{ revid: 102, content: '{{Unregistered CGroup|美国總統}}\n讨论内容' }],
				}] } } });
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				posted.push(params);
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await processSingleNoteTAPage(
			mockApi,
			{ title: '测试条目', revisions: [{ revid: 100, content: '{{NoteTA|G1= 美国總統 |G2=未登記|G3=美國總統}}' }] },
			{ 美国总统: [], 美國總統: [], PresidentsUS: [] },
			{ 美国总统: 'PresidentsUS', 美國總統: 'PresidentsUS' },
			new Set(['Talk:测试条目']),
			null,
			['Template:NoteTA'],
			{ unregisteredTemplate: 'Template:Unregistered CGroup' },
		);
		assert.deepEqual(posted.map(({ title, text }) => [title, text]), [
			['测试条目', '{{NoteTA|G1= 美国总统 |G2=未登記|G3=美國總統}}'],
			['Talk:测试条目', '{{Unregistered CGroup|未登記}}\n讨论内容'],
		]);
	});

	it('language-conversion helpers support Qiuwen zh-sg, zh-mo, and zh-my variants', async () => {
		useQiuwenParser();

		const bidir = normalizeConversionRule('zh-cn:出租车; zh-sg:德士; zh-my:德士MY; zh-mo:的士MO; zh-tw:計程車;');
		assert.deepEqual(
			{ ...bidir?.map },
			{
				'zh-cn': '出租车',
				'zh-mo': '的士MO',
				'zh-my': '德士MY',
				'zh-sg': '德士',
				'zh-tw': '計程車',
			},
		);
		assert.equal(bidir?.normalized, 'zh-cn:出租车;zh-mo:的士MO;zh-my:德士MY;zh-sg:德士;zh-tw:計程車;');

		const lua = parseLuaCGroup(`return {
			{ type = 'item', ['zh-cn'] = '软件', ['zh-sg'] = '软件SG', ['zh-mo'] = '軟件MO' },
			Item(nil, 'zh-my:测试MY; zh-tw:測試TW'),
		}`);
		assert.deepEqual(lua.rules, [
			'zh-cn:软件;zh-mo:軟件MO;zh-sg:软件SG;',
			'zh-my:测试MY;zh-tw:測試TW;',
		]);

		assert.deepEqual(parseSystemConversionTable('* 奈秒=>納秒;', 'zh-mo').rules, ['奈秒=>zh-mo:納秒;']);
		assert.deepEqual(parseSystemConversionTable('* 奈秒=>纳秒;', 'zh-sg').rules, ['奈秒=>zh-sg:纳秒;']);
		assert.deepEqual(parseSystemConversionTable('* 奈秒=>纳秒;', 'zh-my').rules, ['奈秒=>zh-my:纳秒;']);

		const hoisted = processNoteTAArticle('正文-{H|zh-cn:甲;zh-sg:乙}-。', { groupRules: {}, groupAlias: {} });
		assert.equal(hoisted.content, '{{NoteTA\n|1=zh-cn:甲;zh-sg:乙}}\n正文。');

		const bcp47Rule = 'zh-cn:甲;zh-tw:乙;zh-mo:旧;zh-Hant-MO:丙;';
		assert.equal(normalizeConversionRule(bcp47Rule)?.normalized, 'zh-cn:甲;zh-mo:丙;zh-tw:乙;');
		assert.equal(normalizeConversionRule('來源=>zh-Hant-MO:旧;來源=>zh-mo:新;')?.normalized, '來源=>zh-mo:新;');
		assert.equal(processNoteTAArticle(`正文-{H|${bcp47Rule}}-。`, { groupRules: {}, groupAlias: {} }).content,
			'{{NoteTA\n|1=zh-cn:甲;zh-mo:丙;zh-tw:乙}}\n正文。');
		assert.deepEqual(parseLuaCGroup("return {{type='item', ['zh-Hant-MO']='澳門', ['zh-cn']='澳门'}}").rules,
			['zh-cn:澳门;zh-mo:澳門;']);

		const requestedVariants: string[] = [];
		const mockApi = {
			post: (params: MwApiParams) => {
				requestedVariants.push(String(params.variant));
				return Promise.resolve({
					data: { parse: { text: `<div data-idx="0">Test-${String(params.variant)}</div>` } },
				});
			},
		} as unknown as MediaWikiApi;
		await buildConversionAliases(mockApi, ['IT']);
		assert.deepEqual(requestedVariants, ['zh-hans', 'zh-hant', 'zh-cn', 'zh-hk', 'zh-mo', 'zh-my', 'zh-sg', 'zh-tw']);
	});

	it('skips explicitly selected pages in excluded anchor namespaces', async (t) => {
		useQiuwenParser();
		const fetch = t.mock.fn(() => Promise.resolve(json({ query: {} })));
		const api = client(fetch);
		const config = { archiveTemplates: [], archivePages: [], archiveSubpages: [], ignorePages: [] };
		const options = { skipNamespaces: QIUWEN_SKIP_NAMESPACES, deniesEdit: deniesBotEdit };
		for (const title of ['User talk:Example', 'NEA:Example', 'NEA talk:Example']) {
			await runAnchorRepair(api, title, config, options);
			await runArchiveAnchorRepair(api, title, config, options);
		}
		assert.equal(fetch.mock.callCount(), 0);
	});

	it('skips User talk, NEA, and NEA talk namespaces while still fixing matching links on User pages', async () => {
		useQiuwenParser();
		assert.equal(isEditableAnchorPage('User talk:冬梦雨/信报箱', QIUWEN_SKIP_NAMESPACES), false);
		assert.equal(isEditableAnchorPage('NEA:《求闻百科社区周报》/2026年10月26日', QIUWEN_SKIP_NAMESPACES), false);
		assert.equal(isEditableAnchorPage('NEA talk:《求闻百科社区周报》/2026年10月26日', QIUWEN_SKIP_NAMESPACES), false);
		assert.equal(isEditableAnchorPage('User:冬梦雨/信报箱', QIUWEN_SKIP_NAMESPACES), true);
		assert.equal(isEditableAnchorPage('测试条目', QIUWEN_SKIP_NAMESPACES), true);
		assert.equal(isEditableAnchorPage('Qiuwen:首页', QIUWEN_SKIP_NAMESPACES), true);

		const fetchedRevisions: string[] = [];
		const editedTitles: string[] = [];
		const nowIso = new Date().toISOString();
		const oldIso = new Date(Date.now() - 3600_000).toISOString();
		const api = client(async (input) => {
			assert.ok(input instanceof Request);
			if (input.method === 'GET') {
				return json({ query: { tokens: { csrftoken: 'test-token' } } });
			}
			const body = await input.formData();
			const action = body.get('action');
			if (action === 'edit') {
				editedTitles.push(String(body.get('title')));
				return json({ edit: { result: 'Success' } });
			}
			if (body.get('prop') === 'redirects') {
				return json({ query: { pages: { 1: { title: String(body.get('titles')) } } } });
			}
			if (body.get('list') === 'backlinks') {
				return json({
					query: {
						backlinks: [
							{ title: 'NEA:《求闻百科社区周报》/2026年10月26日' },
							{ title: 'User talk:Jiao' },
							{ title: 'User:冬梦雨/信报箱' },
							{ title: '测试条目' },
						],
					},
				});
			}
			if (body.get('generator') === 'transcludedin') {
				assert.equal(body.get('titles'), 'Template:Archives|Template:Archive_box');
				assert.equal(body.get('gtishow'), '!redirect');
				if (body.get('gticontinue')) {
					assert.equal(body.get('gticontinue'), 'next');
					return json({ query: { pages: [
						{ title: 'Qiuwen talk:茶馆/其他' }, { title: 'Qiuwen talk:茶馆/其他/存档/2024年' },
					] } });
				}
				return json({
					'continue': { gticontinue: 'next', 'continue': '||' },
					query: {
						pages: [
							{ title: 'NEA:《求知》/《每日求知》' },
							{ title: 'User talk:Jiao' },
							{ title: 'Qiuwen talk:茶馆/其他' },
						],
					},
				});
			}
			if (body.get('list') === 'allpages') {
				return json({
					query: {
						allpages: [
							{ title: 'Qiuwen talk:茶馆/其他/存档/2026年' },
						],
					},
				});
			}
			if (body.get('prop') === 'revisions') {
				const rawTitle = String(body.get('titles'));
				const title = rawTitle.replaceAll('_', ' ');
				fetchedRevisions.push(title);
				if (title === 'Qiuwen talk:茶馆/其他' || title === 'Project talk:茶馆/其他') {
					return json({
						query: {
							pages: {
								1: {
									revisions: [
										{ revid: 20, timestamp: nowIso, content: '== 当前讨论 ==\n== 新名称 ==' },
										{ revid: 19, timestamp: oldIso, content: '== 当前讨论 ==\n== 旧名称 ==\n== 已归档讨论 ==' },
									],
								},
							},
						},
					});
				}
				if (title === 'Qiuwen talk:茶馆/其他/存档/2026年' || title === 'Project talk:茶馆/其他/存档/2026年') {
					return json({
						query: {
							pages: {
								2: { revisions: [{ revid: 21, timestamp: oldIso, content: '== 已归档讨论 ==' }] },
							},
						},
					});
				}
				if (title === 'User:冬梦雨/信报箱') {
					return json({
						query: {
							pages: {
								4: {
									revisions: [{ revid: 40, content: '[[Qiuwen talk:茶馆/其他#旧名称]] [[Qiuwen talk:茶馆/其他#已归档讨论]]' }],
								},
							},
						},
					});
				}
				if (title === '测试条目') {
					return json({
						query: {
							pages: {
								3: {
									revisions: [{ revid: 30, content: '参考[[Qiuwen talk:茶馆/其他#已归档讨论]]。' }],
								},
							},
						},
					});
				}
				return json({ query: { pages: { '-1': { missing: true } } } });
			}
			if (action === 'parse') {
				return json({ parse: { text: '' } });
			}
			throw new Error(`Unexpected query: ${String(body.get('prop') ?? body.get('list') ?? action)}`);
		});

		const botConfig = {
			archiveTemplates: ['Archives', 'Template:Archive box'],
			archivePages: [],
			archiveSubpages: [],
			ignorePages: [],
		};
		await runAnchorRepair(api, 'Qiuwen talk:茶馆/其他', botConfig, {
			anchorOptions: QIUWEN_ANCHOR_OPTIONS,
			sectionLinkTemplates: QIUWEN_SECTION_LINK_TEMPLATES,
			skipNamespaces: QIUWEN_SKIP_NAMESPACES,
			deniesEdit: deniesBotEdit,
			formatSummary: withBotSummary,
			removeNoticeTemplate: 'Template:Delete',
		});
		assert.equal(fetchedRevisions.some((title) => title.startsWith('NEA') || title.startsWith('User talk:')), false);
		assert.deepEqual(editedTitles.toSorted(), ['Talk:测试条目', 'User:冬梦雨/信报箱']);

		editedTitles.length = 0;
		fetchedRevisions.length = 0;
		await runArchiveAnchorRepair(api, undefined, botConfig, {
			anchorOptions: QIUWEN_ANCHOR_OPTIONS,
			sectionLinkTemplates: QIUWEN_SECTION_LINK_TEMPLATES,
			skipNamespaces: QIUWEN_SKIP_NAMESPACES,
			deniesEdit: deniesBotEdit,
			formatSummary: withBotSummary,
		});
		assert.equal(fetchedRevisions.some((title) => title.startsWith('NEA') || title.startsWith('User talk:')), false);
		assert.equal(fetchedRevisions.some((title) => title.endsWith('/存档/2024年')), false);
		assert.deepEqual(editedTitles.toSorted(), ['User:冬梦雨/信报箱', '测试条目']);
	});
});
