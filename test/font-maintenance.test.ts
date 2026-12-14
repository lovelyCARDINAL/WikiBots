import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { interfaceSources, partitionFonts, protectionUpdate, referencedFonts } from '#moegirl/font-maintenance.ts';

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

test('handles source delimiters and normalizes repeated title whitespace', () => {
	const prefix = 'https://storage.moegirl.org.cn/moegirl/commons/a/ab/';
	assert.deepEqual(referencedFonts([
		`${prefix}first__font.woff2` + '\\"',
		`${prefix}second%20%20font.ttf` + '`',
		`<${prefix}third.ttf>`,
		'[[File:first  font.woff2]]',
	].join('\n')), ['First font.woff2', 'Second font.ttf', 'Third.ttf']);
});

test('fails closed if a Commons filename cannot be decoded', () => {
	assert.throws(() => referencedFonts('https://storage.moegirl.org.cn/moegirl/commons/a/ab/bad%ZZ.woff2'),
		/Invalid encoded Commons filename in font scan: bad%ZZ\.woff2/);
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

test('reads committed font references from widgets and gadgets', () => {
	const dir = mkdtempSync(join(tmpdir(), 'font-maintenance-'));
	const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
	try {
		git('init');
		git('remote', 'add', 'origin', 'https://github.com/MoegirlPediaInterfaceAdmins/MoegirlPediaInterfaceCodes.git');
		mkdirSync(join(dir, 'widgets'));
		mkdirSync(join(dir, 'gadgets'));
		writeFileSync(join(dir, 'widgets/Example.wiki'), '{{filepath:widget.ttf}}');
		writeFileSync(join(dir, 'gadgets/Example.css'), 'url(//img.moegirl.org.cn/common/1/12/Gadget.WOFF2)');
		git('add', '.');
		git('-c', 'user.name=Font Test', '-c', 'user.email=font-test@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '-m', 'fixture');
		writeFileSync(join(dir, 'gadgets/Uncommitted.css'), '{{filepath:uncommitted.ttf}}');
		assert.deepEqual(interfaceSources(dir).flatMap(referencedFonts).sort(), ['Gadget.WOFF2', 'Widget.ttf']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
