import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { getNoteTAJobHandoff } from '#lib/wiki/language-conversion/job-handoff.ts';
import { runLanguageConversionInspection } from '#lib/wiki/language-conversion/run.ts';

const titles = [`萌娘百科:${'漢'.repeat(85)}`, 'Article with spaces'];

test('NoteTA artifact hands off a full 93,007-title list and only publishes a count to Actions outputs', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-noteta-'));
	t.after(() => rm(directory, { recursive: true }));
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	const previous = process.env;
	const env = { ...previous };
	process.env = env;
	t.after(() => {
		process.env = previous;
	});

	delete env.LANGUAGE_CONVERSION_MODE;
	assert.equal(await getNoteTAJobHandoff(), undefined);
	env.LANGUAGE_CONVERSION_MODE = 'report';
	env.GITHUB_OUTPUT = join(directory, 'output');
	env.NOTE_TA_PENDING_OUTPUT = join(directory, 'report-file.json');
	const report = await getNoteTAJobHandoff();
	assert.equal(report?.mode, 'report');

	for (const invalid of [ [], ['One', 'One'], ['One#fragment'], ['A|B'], ['漢'.repeat(171)] ]) {
		await assert.rejects(report.send(invalid), /Invalid NoteTA handoff titles/u);
	}
	await assert.rejects(readFile(env.GITHUB_OUTPUT), { code: 'ENOENT' });

	const candidates = [...titles, ...Array.from({ length: 93_005 }, (_, i) => `近期頁面 ${i} ${'漢'.repeat(40)}`)];
	assert.ok(Buffer.byteLength(JSON.stringify(candidates)) > 4 * 1024 * 1024);
	await report.send(candidates);
	assert.equal(await readFile(env.GITHUB_OUTPUT, 'utf8'), 'pending-count=93007\n');

	env.LANGUAGE_CONVERSION_MODE = 'repair';
	env.NOTE_TA_PENDING_INPUT = env.NOTE_TA_PENDING_OUTPUT;
	env.NOTE_TA_PENDING_OUTPUT = join(directory, 'repair-file.json');
	env.GITHUB_OUTPUT = join(directory, 'repair-output');
	const repair = await getNoteTAJobHandoff();
	assert.equal(repair?.mode, 'repair');
	assert.deepEqual(repair.pending, candidates);
	await repair.send(candidates.slice(-3));
	assert.equal(await readFile(env.GITHUB_OUTPUT, 'utf8'), 'pending-count=3\n');

	env.NOTE_TA_PENDING_INPUT = env.NOTE_TA_PENDING_OUTPUT;
	delete env.NOTE_TA_PENDING_OUTPUT;
	delete env.GITHUB_OUTPUT;
	env.LANGUAGE_CONVERSION_MODE = 'resume';
	const resume = await getNoteTAJobHandoff();
	assert.equal(resume?.mode, 'resume');
	assert.deepEqual(resume.pending, candidates.slice(-3));
	assert.equal('send' in resume, false);
	now = 321 * 60_000;
	assert.equal(repair.canStart(), false);
	assert.equal(resume.canStart(), true);
});

test('resume fails on missing, malformed, duplicate or oversized handoff files', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-noteta-'));
	t.after(() => rm(directory, { recursive: true }));
	const previous = process.env;
	const env: Record<string, string | undefined> = { ...previous, LANGUAGE_CONVERSION_MODE: 'resume' };
	process.env = env;
	t.after(() => { process.env = previous; });
	delete env.NOTE_TA_PENDING_INPUT;
	await assert.rejects(getNoteTAJobHandoff(), /Missing NOTE_TA_PENDING_INPUT/u);
	const pending = join(directory, 'pending.json');
	env.NOTE_TA_PENDING_INPUT = pending;
	await assert.rejects(getNoteTAJobHandoff(), { code: 'ENOENT' });
	await writeFile(pending, 'not JSON');
	await assert.rejects(getNoteTAJobHandoff(), SyntaxError);
	await writeFile(pending, '["duplicate","duplicate"]');
	await assert.rejects(getNoteTAJobHandoff(), /Invalid NoteTA handoff titles/u);
	await truncate(pending, 64 * 1024 * 1024 + 1);
	await assert.rejects(getNoteTAJobHandoff(), /Invalid NoteTA handoff file size/u);
});

const reportNames = { conversionListPage: 'First report', duplicatedReportPage: 'Second report' };

test('report phase hands off only after both writes were confirmed, and stops on a protected report', async (t) => {
	const { exitCode } = process;
	t.after(() => { process.exitCode = exitCode; });
	process.exitCode = undefined;
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'log', () => {});
	t.mock.method(console, 'info', () => {});
	for (const scenario of ['published', 'unchanged', 'protected', 'no candidates'] as const) {
		const events: string[] = [];
		const snapshots = new Map<string, string>();
		const api = {
			post: (params: MwApiParams) => {
				if (params.prop === 'revisions') {
					const title = String(params.titles);
					assert.ok(Object.values(reportNames).includes(title));
					return Promise.resolve({ data: { query: { pages: [{ title, revisions: [{ revid: 12, content: snapshots.get(title) ?? 'old' }] }] } } });
				}
				if (params.generator === 'transcludedin') {
					events.push('discover');
					const pages = scenario === 'no candidates' ? [] : [{ title: 'Article', ns: 0, touched: new Date().toISOString() }];
					return Promise.resolve({ data: { query: { pages } } });
				}
				assert.notEqual(params.action, 'parse');
				return Promise.resolve({ data: { query: {} } });
			},
			postWithToken: (_token: string, params: MwApiParams) => {
				const title = String(params.title);
				events.push(title);
				if (scenario === 'protected' && title === reportNames.duplicatedReportPage) {
					return Promise.reject(new MediaWikiApiError([{ code: 'protectedpage', text: 'Protected' }]));
				}
				snapshots.set(title, String(params.text));
				return Promise.resolve({ data: { edit: { result: 'Success' } } });
			},
		} as unknown as MediaWikiApi;
		const execute = () => runLanguageConversionInspection(api, {
			...reportNames,
			handoff: { mode: 'report', send: (pending) => {
				assert.deepEqual(pending, ['Article']);
				events.push('output');
				return Promise.resolve();
			} },
		});
		if (scenario === 'unchanged') {
			await execute();
			events.length = 0;
		}
		await execute();
		const reports = scenario === 'unchanged' ? [] : Object.values(reportNames);
		const expected = scenario === 'protected' ? reports : [...reports, 'discover', ...scenario === 'no candidates' ? [] : ['output']];
		assert.deepEqual(events, expected, scenario);
		assert.equal(process.exitCode, scenario === 'protected' ? 1 : undefined);
		process.exitCode = undefined;
	}
});

test('repair hands off only unprocessed titles and the resume phase never rediscovers or updates reports', async (t) => {
	t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('', { status: 404 })));
	t.mock.method(console, 'log', () => {});
	t.mock.method(console, 'warn', () => {});
	t.mock.method(console, 'info', () => {});
	const requested: string[] = [];
	const edits: Array<{ title: MwApiParams[string]; text: MwApiParams[string]; baserevid: MwApiParams[string] }> = [];
	const noteTA = '{{NoteTA|1=zh-hans:甲;zh-hant:乙}}';
	const before = `${noteTA}\n-{H|zh-hans:甲;zh-hant:乙}-\n正文`;
	const after = `${noteTA}\n\n正文`;
	const api = {
		post: (params: MwApiParams) => {
			assert.notEqual(params.generator, 'transcludedin');
			assert.notEqual(params.apnamespace, '8');
			if (params.prop === 'revisions') {
				const batch = Array.isArray(params.titles) ? params.titles.join('|') : String(params.titles);
				assert.ok(!Object.values(reportNames).includes(batch));
				requested.push(batch);
				const pages = batch.split('|').map((title) => ({
					title,
					revisions: [{ revid: title === 'First' ? 11 : 22, content: before }],
				}));
				return Promise.resolve({ data: { query: { pages } } });
			}
			return Promise.resolve({ data: { query: {} } });
		},
		postWithToken: (token: string, { action, title, text, baserevid }: MwApiParams) => {
			assert.equal(token, 'csrf');
			assert.equal(action, 'edit');
			edits.push({ title, text, baserevid });
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	let checks = 0;
	let remaining: string[] = [];
	await runLanguageConversionInspection(api, {
		...reportNames,
		handoff: { mode: 'repair', pending: ['First', 'Second'], canStart: () => ++checks <= 2, send: (pending) => {
			remaining = pending;
			return Promise.resolve();
		} },
	});
	assert.deepEqual(remaining, ['Second']);
	assert.deepEqual(edits, [{ title: 'First', text: after, baserevid: 11 }]);
	await runLanguageConversionInspection(api, {
		...reportNames,
		handoff: { mode: 'resume', pending: remaining, canStart: () => true },
	});
	assert.deepEqual(requested, ['First|Second', 'Second']);
	assert.deepEqual(edits, [
		{ title: 'First', text: after, baserevid: 11 },
		{ title: 'Second', text: after, baserevid: 22 },
	]);
});
