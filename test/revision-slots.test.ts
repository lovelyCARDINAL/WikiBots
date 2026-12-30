import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requestMainRevisionSlot } from '#lib/api/revisionSlots.ts';

test('revision slot opt-in respects defaults and legacy parameters on either layer', () => {
	const defaults = { action: 'query', format: 'json', formatversion: 2 };
	const params = { prop: 'revisions', rvprop: 'content|timestamp' };
	assert.deepEqual(requestMainRevisionSlot(params, defaults), { ...params, rvslots: 'main' });
	for (const field of ['rvsection', 'rvparse', 'rvexpandtemplates', 'rvgeneratexml', 'rvdiffto', 'rvdifftotext', 'rvdifftotextpst', 'rvcontentformat', 'rvslots']) {
		assert.equal(requestMainRevisionSlot({ ...params, [field]: '' }, defaults), undefined, field);
		assert.equal(requestMainRevisionSlot(params, { ...defaults, [field]: '' }), undefined, field);
	}
	for (const extra of [{ action: 'parse' }, { format: 'xml' }, { formatversion: '1' }, { rvprop: 'parsetree|content' }, { prop: 'info' }]) {
		assert.equal(requestMainRevisionSlot({ ...params, ...extra }, defaults), undefined);
	}
});
