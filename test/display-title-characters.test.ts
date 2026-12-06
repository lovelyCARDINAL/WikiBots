import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasAllowedDisplayTitleCharacters } from '#moegirl/lib/display-title-characters.ts';

test('display-title character check preserves the report’s accepted ranges', () => {
	for (const value of [' Aあ！𠀀', '\u0020\u3fff\uff01\uffff', '\u{10000}\u{10ffff}']) {
		assert.equal(hasAllowedDisplayTitleCharacters(value), true, JSON.stringify(value));
	}
	for (const value of ['', 'A\n', '\u001f', '\u4000', '\uff00', '\ud800', '\udfff']) {
		assert.equal(hasAllowedDisplayTitleCharacters(value), false, JSON.stringify(value));
	}
});
