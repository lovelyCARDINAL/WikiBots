import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	alreadyArchived, appendFileInfoArchive, archiveRowCount, cutoffRows,
	readFileInfoArchive, readFileInfoMain, renderFileInfoMain, resolveCutoffRows,
} from '#moegirl/lib/file-info-archive.ts';

const header = '{{mbox|text=记录}}\n\n{| class="wikitable sortable"\n!用户\n!文件名\n!类型\n!内容\n!备注';
const row = (i: number) => `|{{user|U${i}}} || [[cm:File:${i}.png|File:${i}.png]] || 源地址 || <code><nowiki>多\n行${i}</nowiki></code> ||`;
const rows = (first: number, count: number) => Array.from({ length: count }, (_, i) => row(first + i));
const oldMain = (first: number, count: number) => readFileInfoMain(header + rows(first, count).map((entry) => `\n|-\n${ entry}`).join(''));

test('legacy cutoff keeps only the overlap after manual archiving', () => {
	const current = oldMain(1401, 600);
	const past = oldMain(1, 1600);
	assert.equal(cutoffRows(current, past), 200);
	assert.equal(archiveRowCount(300, 200), 200);
	assert.equal(archiveRowCount(600, 200), 400);
	assert.equal(archiveRowCount(200, 0), 0);
	assert.equal(archiveRowCount(201, 0), 1);
	assert.equal(cutoffRows(current, oldMain(1, 10)), undefined);
});

test('numbered cutoff can recognize when all old rows have already moved', () => {
	const past = readFileInfoMain(renderFileInfoMain(header, 4, rows(4, 8), [1]));
	const current = readFileInfoMain(renderFileInfoMain(header, 12, rows(12, 5), [1, 2]));
	assert.equal(cutoffRows(current, past), 0);
	assert.match(current.header, /\[\[\/存档2\|存档2\]\]/);
	assert.deepEqual(current.rows, rows(12, 5));
});

test('archive appends up to 750 with global numbering and a resumable checkpoint', () => {
	const entries = rows(1401, 800);
	const previous = readFileInfoArchive(`{|\n!序号\n|-\n|1400\n${ row(1400) }\n|}`);
	const first = readFileInfoArchive(appendFileInfoArchive(previous.body, 1401, entries, 0, 749));
	assert.equal(first.count, 750);
	assert.equal(first.last, 2149);
	assert.equal(alreadyArchived(first, 1401, entries, 800), 749);
	assert.throws(() => alreadyArchived(first, 1401, rows(1402, 800), 800), /does not match/);
	const second = readFileInfoArchive(appendFileInfoArchive(undefined, 1401, entries, 749, 800));
	assert.equal(second.count, 51);
	assert.equal(second.last, 2200);
	assert.equal(alreadyArchived(second, 1401, entries, 800), 800);
	assert.equal(alreadyArchived(second, 2201, [], 0), 0);
});

test('reads existing archive numbers on the same line as the user cell', () => {
	const archive = readFileInfoArchive(`{|\n!序号\n|-\n| 349 ||${ row(349).slice(1) }\n|}`);
	assert.equal(archive.last, 349);
});

async function* snapshots(...pages: Array<ReturnType<typeof readFileInfoMain>>) {
	yield* pages;
}

test('notes do not affect retention but are carried into the archive', () => {
	const oldRows = rows(1, 2);
	oldRows[0] = oldRows[0].replace('多\n行1', '多||行\n1');
	const past = readFileInfoMain(renderFileInfoMain(header, 1, oldRows));
	const currentRows = [`${oldRows[0] } 人工处理 || 说明`, oldRows[1], row(3)];
	const current = readFileInfoMain(renderFileInfoMain(header, 1, currentRows));
	assert.equal(cutoffRows(current, past), 2);
	assert.match(appendFileInfoArchive(undefined, 1, current.rows, 0, 2), /人工处理 \|\| 说明/);
});

test('a confirmed blank revision resolves a manually reset legacy log', async () => {
	const current = oldMain(8, 2);
	const past = oldMain(1, 7);
	assert.equal(await resolveCutoffRows(current, past, snapshots(readFileInfoMain(''))), 0);
	await assert.rejects(resolveCutoffRows(current, past, snapshots()), /Cannot match/);
});

test('a numbered snapshot resolves a legacy cutoff with no remaining overlap', async () => {
	const past = oldMain(1, 7);
	const firstNumbered = readFileInfoMain(renderFileInfoMain(header, 1, rows(1, 10)));
	const current = readFileInfoMain(renderFileInfoMain(header, 8, rows(8, 5)));
	assert.equal(await resolveCutoffRows(current, past, snapshots(firstNumbered)), 0);
});

test('archive validation rejects gaps, extra row separators and absent closing markers', () => {
	const valid = `{|\n!序号\n|-\n|1\n${row(1)}\n|-\n|2\n${row(2)}\n|}`;
	assert.equal(readFileInfoArchive(valid).count, 2);
	for (const malformed of [valid.replace('|2\n', '|3\n'), valid.replace('|}', '|-\n|}'), valid.slice(0, -3)]) {
		assert.throws(() => readFileInfoArchive(malformed), /Unexpected FileInfo archive table/u);
	}
});
