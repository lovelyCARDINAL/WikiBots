import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createNoteTAContinuation, parseNoteTACheckpoint } from '#lib/wiki/language-conversion/continuation.ts';
import { decodeNoteTAHandoff, encodeNoteTAHandoff } from '#lib/wiki/language-conversion/job-handoff.ts';

test('NoteTA continuation resumes only the current saved run and never dispatches a second handoff', async () => {
	let sha = 'initial';
	let content = 'null';
	let now = 0;
	const signals: string[] = [];
	const factory = (attempt: string, from?: string) => createNoteTAContinuation({
		attempt,
		from,
		now: () => now,
		read: () => Promise.resolve({ sha, content }),
		write: (value, expectedSha) => {
			assert.equal(expectedSha, sha);
			sha += '1';
			content = value;
			return Promise.resolve();
		},
		signal: (owner) => {
			signals.push(owner);
			return Promise.resolve();
		},
	});
	const first = factory('100.1');
	assert.deepEqual(await first.load(), { stale: false });
	assert.equal(first.canStart(), true);
	now += 320 * 60 * 1000;
	assert.equal(first.canStart(), false);
	await first.save(['One', 'Two']);
	await first.signalResume();
	assert.deepEqual(signals, ['100.1']);

	const continuation = factory('101.1', '100.1');
	assert.deepEqual(await continuation.load(), { pending: ['One', 'Two'], stale: false });
	await continuation.save(['Two']);
	await continuation.signalResume();
	assert.deepEqual(signals, ['100.1']);
	assert.deepEqual(await factory('102.1', '100.1').load(), { stale: true });

	// Another fresh run may enter the same queue before a delayed continuation.
	assert.deepEqual(await factory('103.1').load(), { stale: false });
	assert.deepEqual(await factory('104.1', '101.1').load(), { stale: true });
});

test('NoteTA checkpoint rejects malformed state, duplicate titles and cross-attempt injection', () => {
	for (const value of [
		{ attempt: 'x.1', pending: ['One'] },
		{ attempt: '100.1', pending: ['One', 'One'] },
		{ attempt: '100.1', pending: ['One#fragment'] },
		{ attempt: '100.1', pending: ['A|B'] },
		{ attempt: '100.1', pending: [1] },
	]) {
		assert.throws(() => parseNoteTACheckpoint(JSON.stringify(value)), /Invalid NoteTA checkpoint/u);
	}
});

test('NoteTA transfers remaining titles through one job output without a repository checkpoint', () => {
	const titles = ['漢字轉換', 'Article with spaces'];
	const payload = encodeNoteTAHandoff(titles);
	assert.match(payload, /^[A-Za-z0-9+/]+={0,2}$/u);
	assert.deepEqual(decodeNoteTAHandoff(payload), titles);
});
