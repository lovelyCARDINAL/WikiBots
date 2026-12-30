import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { maintainFilterMessages } from '#moegirl/abuse-filter-messages-maintenance.ts';
import { filterMessageNoticeOwner, filterMessageRootPattern, planFilterMessages, readFilterMessagePages, readFilterStatuses } from '#moegirl/lib/abuse-filter-messages.ts';
import { readMissingMessageRoots, syncMissingMessageNotice, updateMissingMessageNotice } from '#moegirl/lib/missing-message.ts';

const wikiPages = (...titles: string[]) => titles.map((title, index) => ({ title, pageid: index + 1 }));

test('deletes both message families and nested subpages only for explicitly deleted filter IDs', () => {
	const zh = wikiPages(
		'MediaWiki:Abusefilter-warning-007',
		'MediaWiki:Abusefilter-warning-007/doc/example',
		'MediaWiki:Abusefilter-disallowed-007/zh-hk',
		'MediaWiki:Abusefilter-warning-070',
		'MediaWiki:Abusefilter-warning-007.custom',
		'MediaWiki:Abusefilter-warning-7',
		'MediaWiki:Abusefilter-warning-0007',
		'MediaWiki:Abusefilter-warning-0070',
		'MediaWiki:Abusefilter-disallowed-1001/zh-tw',
		'MediaWiki:Abusefilter-warning-008',
	);
	const commons = wikiPages('MediaWiki:Abusefilter-disallowed-007', 'MediaWiki:Abusefilter-warning-009');
	const { missing, unused } = planFilterMessages([
		{ id: 7, description: '【共享站】已删除', actions: 'warn,disallow', deleted: '' },
		{ id: 8, description: '未删除', actions: '', deleted: false },
		{ id: 1001, description: '已删除', actions: [], deleted: true },
	], { zh, commons });
	assert.equal(missing.size, 0);
	assert.deepEqual(unused, [
		...zh.slice(0, 3).map((page) => ({ ...page, site: 'zh', filterId: 7 })),
		{ ...zh[8], site: 'zh', filterId: 1001 },
		{ ...commons[0], site: 'commons', filterId: 7 },
	]);
});

test('checks exact message roots and five variants on the assigned site, for enabled, undeleted filters', () => {
	const warn = 'MediaWiki:Abusefilter-warning-007';
	const disallow = 'MediaWiki:Abusefilter-disallowed-007';
	const shared = 'MediaWiki:Abusefilter-disallowed-009';
	const suffixes = ['', '/zh-hans', '/zh-cn', '/zh-hant', '/zh-tw', '/zh-hk'];
	const zh = wikiPages(...suffixes.map((suffix) => warn + suffix), shared);
	const commons = wikiPages(disallow, `${shared}/zh-hans`, `${shared}/zh-tw`);
	const { missing, unused } = planFilterMessages([
		{ id: 7, description: '中文站', actions: 'warn,disallow', enabled: '' },
		{ id: 8, description: '其他动作', actions: ['block', 'tag'], enabled: true },
		{ id: 9, description: '【共享站】共享站', actions: ['disallow'], enabled: true },
	], { zh, commons });
	assert.deepEqual([...missing], [
		[disallow, { zh: suffixes.map((suffix) => disallow + suffix) }],
		[shared, { commons: ['', '/zh-cn', '/zh-hant', '/zh-hk'].map((suffix) => shared + suffix) }],
	]);
	assert.deepEqual(unused, []);
});

test('discovers existing reminders at canonical padded roots, not other names or subpages', async () => {
	const api = {
		post: () => Promise.resolve({ data: { query: { embeddedin: wikiPages(
			'MediaWiki talk:Abusefilter-warning-001',
			'MediaWiki talk:Abusefilter-disallowed-099',
			'MediaWiki talk:Abusefilter-warning-100',
			'MediaWiki talk:Abusefilter-warning-1001',
			'MediaWiki talk:Abusefilter-warning-1',
			'MediaWiki talk:Abusefilter-warning-0001',
			'MediaWiki talk:Abusefilter-warning-000',
			'MediaWiki talk:Abusefilter-warning-001/zh-cn',
		) } } }),
	} as unknown as MediaWikiApi;
	assert.deepEqual([...await readMissingMessageRoots(api, filterMessageRootPattern)], [
		'MediaWiki:Abusefilter-warning-001',
		'MediaWiki:Abusefilter-disallowed-099',
		'MediaWiki:Abusefilter-warning-100',
		'MediaWiki:Abusefilter-warning-1001',
	]);
});

test('maintains its own notice only and uses the commons links on the zh discussion page', () => {
	const original = '{{Missing message|pages=人工维护}}\n== 留言 ==\n内容';
	const missing = { commons: ['MediaWiki:Abusefilter-warning-007/zh-hk'] };
	const text = updateMissingMessageNotice(original, missing, filterMessageNoticeOwner);
	assert.match(text, /\[\[:cm:MediaWiki:Abusefilter-warning-007\/zh-hk\|/);
	assert.equal(updateMissingMessageNotice(text, missing, filterMessageNoticeOwner), text);
	assert.equal(updateMissingMessageNotice(text, {}, 'interface-messages-maintenance'), text);
	assert.equal(updateMissingMessageNotice(text, {}, filterMessageNoticeOwner), original);
});

test('reads continued filter statuses without fetching patterns or inferring deletion from a missing row', async () => {
	const calls: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			calls.push(params);
			return Promise.resolve({ data: params.abfstartid === 1
				? { query: { abusefilters: [{ id: 1, description: '规则 A', actions: 'warn', deleted: '' }] } }
				: { query: { abusefilters: [] }, 'continue': { abfstartid: 1, 'continue': '-||' } } });
		},
	} as unknown as MediaWikiApi;
	assert.equal((await readFilterStatuses(api))[0].deleted, '');
	assert.equal(calls[0].abfprop, 'id|description|actions|status');
	assert.equal(calls[1].abfstartid, 1);
});

test('filter status validation accepts empty actions but rejects mixed action arrays', async () => {
	for (const actions of ['', [] ]) {
		const api = { post: () => Promise.resolve({ data: { query: { abusefilters: [{ id: 1, description: '规则', actions }] } } }) } as unknown as MediaWikiApi;
		assert.equal((await readFilterStatuses(api)).length, 1);
	}
	const api = { post: () => Promise.resolve({ data: { query: { abusefilters: [{ id: 1, description: '规则', actions: ['warn', 42] }] } } }) } as unknown as MediaWikiApi;
	await assert.rejects(() => readFilterStatuses(api), /状态响应无效/);
});

test('reads both namespaces by prefix and rejects incomplete results instead of assuming missing pages', async () => {
	const prefixes: unknown[] = [];
	const api = {
		post(params: MwApiParams) {
			prefixes.push(params.apprefix);
			return Promise.resolve({ data: params.apprefix === 'Abusefilter-warning-'
				? { query: { allpages: wikiPages('MediaWiki:Abusefilter-warning-007') } }
				: { warnings: { allpages: 'incomplete' }, query: { allpages: [] } } });
		},
	} as unknown as MediaWikiApi;
	await assert.rejects(readFilterMessagePages(api), /未能完整/);
	assert.deepEqual(prefixes, ['Abusefilter-warning-', 'Abusefilter-disallowed-']);
});

test('writes the reminder but skips deletion if a filter was restored after planning', async () => {
	const root = 'MediaWiki:Abusefilter-warning-007';
	const requests: [string, MwApiParams][] = [];
	const writes: [string, MwApiParams][] = [];
	const makeApi = (site: string) => ({
		post(params: MwApiParams) {
			requests.push([site, params]);
			if (params.list === 'abusefilters') {
				const old = { id: 7, actions: '', description: '已恢复', ...params.abfstartid ? {} : { deleted: '' } };
				const active = { id: 8, actions: 'warn', description: '【共享站】测试', enabled: '' };
				return Promise.resolve({ data: { query: { abusefilters: params.abfstartid ? [old] : [old, active] } } });
			}
			if (params.list === 'allpages') {
				return Promise.resolve({ data: { query: { allpages: site === 'zh' && params.apprefix === 'Abusefilter-warning-' ? wikiPages(root) : [] } } });
			}
			if (params.list === 'embeddedin') {
				return Promise.resolve({ data: { query: { embeddedin: [] } } });
			}
			if (params.meta === 'userinfo') {
				return Promise.resolve({ data: { query: { userinfo: { rights: ['delete'] } } } });
			}
			return Promise.resolve({ data: { query: { pages: params.pageids ? wikiPages(root) : [{ title: params.titles, missing: true }] } } });
		},
		postWithToken(_token: string, params: MwApiParams) {
			writes.push([site, params]);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	}) as unknown as MediaWikiApi;
	const zh = makeApi('zh');
	const commons = makeApi('commons');
	await maintainFilterMessages(zh, commons);
	assert.equal(writes.length, 1);
	assert.equal(writes[0][0], 'zh');
	assert.equal(writes[0][1].title, 'MediaWiki talk:Abusefilter-warning-008');
	assert.equal(writes[0][1].createonly, true);
	assert.match(String(writes[0][1].text), /\[\[:cm:MediaWiki:Abusefilter-warning-008\|/);
	assert(requests.some(([, params]) => params.abfstartid === 7 && params.abfendid === 7));
	assert(requests.filter(([, params]) => params.list === 'abusefilters').every(([site]) => site === 'zh'));
});

test('clearing a filter notice deletes the empty discussion page', async () => {
	const title = 'MediaWiki:Abusefilter-warning-007';
	const content = updateMissingMessageNotice('', { zh: [title] }, filterMessageNoticeOwner);
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => Promise.resolve({ data: { query: params.meta === 'userinfo'
			? { userinfo: { rights: ['delete'] } }
			: { pages: [{ lastrevid: 9, revisions: [{ slots: { main: { content } } }] }] } } }),
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { 'delete': { title: params.title } } });
		},
	} as unknown as MediaWikiApi;
	await syncMissingMessageNotice(api, title, {}, { owner: filterMessageNoticeOwner });
	assert.equal(writes.length, 1);
	assert.equal(writes[0].action, 'delete');
	assert.equal(writes[0].title, 'MediaWiki talk:Abusefilter-warning-007');
});

test('removes bot reminders for disabled and deleted filters without deleting messages for disabled ones', async () => {
	const roots = ['MediaWiki:Abusefilter-warning-001', 'MediaWiki:Abusefilter-disallowed-002', 'MediaWiki:Abusefilter-warning-003'];
	const manual = '{{Missing message|pages=人工维护}}';
	const writes: MwApiParams[] = [];
	const api = {
		post(params: MwApiParams) {
			if (params.list === 'abusefilters') {
				return Promise.resolve({ data: { query: { abusefilters: [
					{ id: 1, description: '未返回启用标记', actions: 'warn' },
					{ id: 2, description: '停用', actions: ['disallow'], enabled: false },
					{ id: 3, description: '已删除', actions: 'warn', enabled: true, deleted: '' },
				] } } });
			}
			if (params.list === 'allpages') {
				return Promise.resolve({ data: { query: { allpages: params.apprefix === 'Abusefilter-warning-' ? wikiPages(roots[0]) : wikiPages(roots[1]) } } });
			}
			if (params.list === 'embeddedin') {
				return Promise.resolve({ data: { query: { embeddedin: wikiPages(...roots.map((root) => root.replace('MediaWiki:', 'MediaWiki talk:'))) } } });
			}
			const title = typeof params.titles === 'string' ? params.titles : '';
			const root = title.replace('MediaWiki talk:', 'MediaWiki:');
			assert(roots.includes(root));
			const content = updateMissingMessageNotice(manual, { zh: [root] }, filterMessageNoticeOwner);
			return Promise.resolve({ data: { query: { pages: [{ lastrevid: 9, revisions: [{ slots: { main: { content } } }] }] } } });
		},
		postWithToken(_token: string, params: MwApiParams) {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	await maintainFilterMessages(api, api);
	assert.deepEqual(writes.map(({ action, title, text }) => [action, title, text]), roots.map((root) => [
		'edit', root.replace('MediaWiki:', 'MediaWiki talk:'), manual,
	]));
});
