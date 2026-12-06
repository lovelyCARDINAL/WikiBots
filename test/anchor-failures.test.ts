import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { RateLimitBudgetExceededError } from '#lib/api/mediaWikiApi.ts';
import logger from '#lib/runtime/logger.ts';
import { runArchiveAnchorRepair } from '#lib/wiki/anchor/archive.ts';
import { saveOrDeleteTalkPage } from '#lib/wiki/deletePage.ts';

const archiveConfig = { ignorePages: [], archivePages: ['Broken', 'Healthy'], archiveSubpages: [], archiveTemplates: [] };

function archiveMock({ failure, afterConflict = false }: { failure: Error; afterConflict?: boolean }) {
	const writes: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			const title = String(params.titles);
			const response = (value: Record<string, unknown>) => Promise.resolve({ data: { query: value } });
			if (params.list === 'allpages') {
				const board = String(params.apprefix).slice(0, -1);
				const suffixes = board === 'Broken' ? ['Archive', '2025'] : ['Archive'];
				return response({ allpages: suffixes.map((suffix) => ({ title: `${board}/${suffix}` })) });
			}
			if (params.list === 'backlinks') {
				return response({ backlinks: [{ title: `${String(params.bltitle)}Linker` }] });
			}
			if (params.prop === 'redirects') {
				return response({ pages: [{ title }] });
			}
			assert.equal(params.prop, 'revisions');
			if (title === 'Broken/2025' && (!afterConflict || writes.length)) {
				return Promise.reject(failure);
			}
			const content = title.endsWith('/Archive') ? '== Old ==' : title.endsWith('/2025') ? '== Another ==' :
				title.endsWith('Linker') ? `[[${title.slice(0, -'Linker'.length)}#Old]]` : '== Current ==';
			return response({ pages: [{ title, revisions: [{ revid: 1, content }] }] });
		},
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return afterConflict && writes.length === 1
				? Promise.reject(new MediaWikiApiError([{ code: 'editconflict', text: 'Edit conflict' }]))
				: Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	return { api, writes };
}

test('an unread archive reports its own title, prevents an incomplete board rewrite, and does not stop other boards', async (t) => {
	const warn = t.mock.method(logger, 'warn', () => {});
	const { api, writes } = archiveMock({ failure: new Error('Archive content unavailable') });
	const { exitCode } = process;
	try {
		await runArchiveAnchorRepair(api, undefined, archiveConfig, { deniesEdit: () => false });
		assert.deepEqual(writes.map(({ title }) => title), ['HealthyLinker']);
		assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
			'锚点页面处理汇总：跳过 0 项，失败 1 项。',
			'[失败] Broken/2025：Archive content unavailable',
		]);
		assert.equal(process.exitCode, 1);
	} finally {
		process.exitCode = exitCode;
	}
});

test('a conflict retry never writes a backlink with a partially refreshed archive map', async (t) => {
	const warn = t.mock.method(logger, 'warn', () => {});
	const { api, writes } = archiveMock({ failure: new Error('Archive unavailable on refresh'), afterConflict: true });
	const { exitCode } = process;
	try {
		await runArchiveAnchorRepair(api, 'Broken', archiveConfig, { deniesEdit: () => false });
		assert.deepEqual(writes.map(({ title }) => title), ['BrokenLinker']);
		assert.ok(warn.mock.calls.some(({ arguments: args }) => args[0] === '[失败] Broken/2025：Archive unavailable on refresh'));
		assert.equal(process.exitCode, 1);
	} finally {
		process.exitCode = exitCode;
	}
});

test('a global archive read error logs its title and escapes the page and board handlers unchanged', async (t) => {
	const warn = t.mock.method(logger, 'warn', () => {});
	const failure = new MediaWikiApiError([{ code: 'readapidenied', text: 'Global read denial' }]);
	const { api, writes } = archiveMock({ failure });
	await assert.rejects(runArchiveAnchorRepair(api, 'Broken', archiveConfig, { deniesEdit: () => false }), (error) => error === failure);
	assert.deepEqual(writes, []);
	assert.deepEqual(warn.mock.calls.map(({ arguments: args }) => args[0]), [
		'锚点页面处理汇总：跳过 0 项，失败 1 项。',
		'[失败] Broken/2025：Global read denial',
	]);
});

test('fatal delete-rights lookup errors propagate unchanged without a blank edit', async () => {
	const failures = [
		new MediaWikiApiError([{ code: 'readapidenied', text: 'Global read denial' }]),
		new RateLimitBudgetExceededError(1000, 500),
	];
	for (const failure of failures) {
		let writes = 0;
		const api = {
			post: () => Promise.reject(failure),
			postWithToken: () => {
				writes++;
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		await assert.rejects(saveOrDeleteTalkPage(api, {
			title: 'Talk:Resolved', content: '', baseRevisionId: 11, allowDelete: true, summary: 'Remove notice',
		}), (error) => error === failure);
		assert.equal(writes, 0);
	}
});

test('a fulfilled protected deletion response cannot trigger a blank edit or report success', async () => {
	const actions: unknown[] = [];
	const api = {
		post: () => Promise.resolve({ data: { query: { userinfo: { rights: ['delete'] } } } }),
		postWithToken: (_token: string, { action }: MwApiParams) => {
			actions.push(action);
			return Promise.resolve({ data: { errors: [{ code: 'protectedpage', text: 'Protected talk page' }] } });
		},
	} as unknown as MediaWikiApi;
	await assert.rejects(saveOrDeleteTalkPage(api, {
		title: 'Talk:Protected', content: '', baseRevisionId: 11, allowDelete: true, summary: 'Remove notice',
	}), (error: unknown) => MediaWikiApiError.is(error) && error.code === 'protectedpage');
	assert.deepEqual(actions, ['delete']);
});
