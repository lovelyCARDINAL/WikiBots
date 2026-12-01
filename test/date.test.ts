import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	DAY_MS,
	MINUTE_MS,
	elapsedDays,
	elapsedMinutes,
	formatCST,
	isUtcSunday,
	maxTimestamp,
} from '#lib/runtime/date.ts';

test('formatCST formats timestamps in UTC+08:00 with and without seconds', () => {
	assert.equal(formatCST('2026-11-30T18:05:09Z'), '2026-12-01 02:05 (CST)');
	assert.equal(formatCST('2026-11-30T18:05:09Z', true), '2026-12-01 02:05:09 (CST)');
	assert.equal(formatCST('invalid'), 'Invalid date (CST)');
	assert.equal(formatCST(1e16), 'Invalid date (CST)');
});

test('elapsedDays and elapsedMinutes truncate toward zero like moment.diff', () => {
	const now = Date.parse('2026-12-01T12:00:00Z');
	assert.equal(elapsedDays(now - 2 * DAY_MS - 3_600_000, now), 2);
	assert.equal(elapsedDays(now - (DAY_MS - 1), now), 0);
	assert.equal(elapsedMinutes(now - 20 * MINUTE_MS - 45_000, now), 20);
	assert.equal(elapsedMinutes(now + 1, now), 0);
});

test('isUtcSunday checks the UTC day of week', () => {
	assert.equal(isUtcSunday('2026-11-29T23:59:59Z'), true);
	assert.equal(isUtcSunday('2026-11-30T00:00:00Z'), false);
});

test('maxTimestamp ignores missing and invalid values and retains the Unix epoch', () => {
	assert.equal(maxTimestamp([null, undefined, false, '', 'not-a-date', Infinity, 1e16]), null);
	assert.equal(maxTimestamp([maxTimestamp(['1970-01-01T00:00:00Z']), -1]), 0);
	assert.equal(
		maxTimestamp([
			'2026-11-28T00:00:00Z',
			false,
			null,
			'2026-11-30T12:00:00Z',
			'invalid',
		]),
		Date.parse('2026-11-30T12:00:00Z'),
	);
});
