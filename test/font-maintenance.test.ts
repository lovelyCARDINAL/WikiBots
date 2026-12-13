import assert from 'node:assert/strict';
import test from 'node:test';
import { partitionFonts, protectionUpdate, referencedFonts, widgetImportMerge } from '#moegirl/font-maintenance.ts';

test('collects Commons fonts from encoded storage URLs and wiki references', () => {
	assert.deepEqual(referencedFonts(`
		@font-face { src: url("https://storage.moegirl.org.cn/moegirl/commons/a/ab/%E5%AD%97%E4%BD%93%20A.ttf?v=2"); }
		url(//img.moegirl.org.cn/common/1/12/icon.woff2) format("woff2")
		{{filepath:icon.woff2}}
		[[:File:another_font.TTF|字体]]
		url(https://example.com/external.woff2)
		[[File:sample.png]]
	`), ['字体 A.ttf', 'Icon.woff2', 'Another font.TTF']);
});

test('partitions only font titles according to the explicit allowlist', () => {
	assert.deepEqual(partitionFonts(['File:Keep.ttf', 'File:Other.woff2', 'File:Keep.ttf'], new Set(['Keep.ttf'])), {
		keep: ['File:Keep.ttf'], remove: ['File:Other.woff2'],
	});
	assert.throws(() => partitionFonts(['File:NotAFont.png'], new Set()), /Not a font title/);
});

test('sets different movement and upload levels without removing unrelated edit protection', () => {
	const levels = { move: 'sysop', upload: 'extendedconfirmed' };
	assert.deepEqual(protectionUpdate([{ type: 'edit', level: 'autoconfirmed', expiry: '2027-01-01T00:00:00Z' }], levels), {
		protections: 'edit=autoconfirmed|move=sysop|upload=extendedconfirmed',
		expiry: '2027-01-01T00:00:00Z|infinite|infinite',
	});
	assert.equal(protectionUpdate([
		{ type: 'move', level: 'sysop', expiry: 'infinity' },
		{ type: 'upload', level: 'extendedconfirmed', expiry: 'infinity' },
	], levels), undefined);
});

test('does not accept an unmerged Widget import, even if GitHub gives it a test merge SHA', () => {
	const merge_commit_sha = 'a'.repeat(40);
	assert.throws(() => widgetImportMerge({ merged: false, merge_commit_sha }), /#1282 must be merged/);
	assert.equal(widgetImportMerge({ merged: true, merge_commit_sha }), merge_commit_sha);
});
