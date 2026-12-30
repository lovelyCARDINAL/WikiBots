import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deniesBotEdit } from '#lib/wiki/bots.ts';

test('editing and notification restrictions are independent', () => {
	for (const [content, notification, expected] of [
		['{{Bots}}', false, false],
		['{{Bots|allow=}}', false, true],
		['{{Bots|deny=}}', true, false],
		['{{Bots|allow=Example|deny=Example}}', false, true],
		['{{Bots|optout=all}}', false, false],
		['{{Bots|optout=all}}', true, true],
		['{{Bots|optout=FileInfo}}', 'fileinfo', true],
		['{{Bots|optout=FileInfo}}', true, false],
		['{{Bots|optout=FileInfo}}', '', false],
	] as const) {
		assert.equal(deniesBotEdit(content, 'Example', notification), expected, content);
	}
});
