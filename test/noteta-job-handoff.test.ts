import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { decodeNoteTAHandoff, encodeNoteTAHandoff, getNoteTAJobHandoff } from '#lib/wiki/language-conversion/job-handoff.ts';

const titles = [`萌娘百科:${'漢'.repeat(85)}`, 'Article with spaces'];

test('NoteTA handoff preserves valid long titles with a namespace prefix', () => {
	const payload = encodeNoteTAHandoff(titles);
	assert.ok(payload);
	assert.match(payload, /^[A-Za-z0-9+/]+={0,2}$/u);
	assert.deepEqual(decodeNoteTAHandoff(payload), titles);
	for (const invalid of [ [], ['One', 'One'], ['One#fragment'], ['A|B'], ['漢'.repeat(171)] ]) {
		assert.throws(() => encodeNoteTAHandoff(invalid), /Invalid NoteTA handoff titles/u);
	}
	assert.throws(() => decodeNoteTAHandoff('Unsafe\noutput=true'), /Invalid NoteTA handoff payload/u);
});

test('NoteTA writes one job output, skips oversized queues, and resumes without another handoff', async (t) => {
	const directory = await mkdtemp(join(tmpdir(), 'wikibots-noteta-'));
	t.after(() => rm(directory, { recursive: true }));
	const previous = process.env;
	const env = { ...previous };
	process.env = env;
	t.after(() => {
		process.env = previous;
	});

	delete env.LANGUAGE_CONVERSION_MODE;
	assert.equal(getNoteTAJobHandoff(), undefined);
	env.LANGUAGE_CONVERSION_MODE = 'initial';
	env.GITHUB_OUTPUT = join(directory, 'output');
	const initial = getNoteTAJobHandoff();
	assert.ok(initial);
	assert.equal(await initial.send(titles), true);
	const oversized = Array.from({ length: 17_000 }, (_, index) => `${index}${'漢'.repeat(85)}`);
	assert.equal(await initial.send(oversized), false);
	const output = await readFile(env.GITHUB_OUTPUT, 'utf8');
	const match = /^pending=([A-Za-z0-9+/]+=*)\n$/u.exec(output);
	assert.ok(match);

	env.LANGUAGE_CONVERSION_MODE = 'resume';
	env.NOTE_TA_PENDING = match[1];
	const resume = getNoteTAJobHandoff();
	assert.ok(resume);
	assert.deepEqual(resume.pending, titles);
	await assert.rejects(resume.send(titles), /do not hand off again/u);
});
