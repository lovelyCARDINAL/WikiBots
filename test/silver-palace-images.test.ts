import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { collectCharacterImages, decideImage, fileDescription, fileSha, gitBlobSha, ownedUpload, parseState, validateImageBytes, type CharacterImage, type SourceBlob } from '#moegirl/lib/silver-palace-images.ts';

const hash = 'a'.repeat(40);
const otherHash = 'b'.repeat(40);
const bot = '星海-adminbot';
const root = 'wiki/public/icons/Character/';
const relative = 'TransparentIllustration/T_TransparentIllustration_1501';
const image: CharacterImage = {
	path: `${root + relative }-full.webp`,
	sha: hash,
	size: 100,
	characterId: 1501,
	category: '厄什栗',
	filename: 'SilverPalace-Ashley-FullBody.webp',
};

test('uses character and skin paths, favors full resolution and omits unselected types', () => {
	const paths = [
		`${relative }.webp`,
		`${relative }-full.webp`,
		'CharacterBust/T_Character_Bust_1501.webp',
		'GachaResultCharacter/T_CharacterPortrait_15011_Skin_1-full.webp',
		'TransparentIllustration/T_TransparentIllustration_15011_Skin_1-full.webp',
	];
	const blobs = new Map<string, SourceBlob>(paths.map((path) => [root + path, { path: root + path, sha: hash, size: 100 }]));
	const character = {
		id: 1501,
		names: { zh: '厄什栗', en: 'Ashley' },
		skills: [1],
		icons: {
			card: '/icons/Character/CharacterBust/T_Character_Bust_1501.png',
			trial_img: `/icons/Character/${ relative }.png`,
			head: '/icons/Character/CharacterHead/icon_character_head_1501.png',
		},
		skins: [
			{ id: 101501000, is_default: true, names: { zh: '灰姑娘', en: 'Cinderella' }, icons: {} },
			{
				id: 101501001,
				is_default: false,
				names: { zh: '魔法一夜', en: 'Night of Enchantment' },
				icons: {
					unlock_illustration: '/icons/Character/GachaResultCharacter/T_CharacterPortrait_15011_Skin_1.png',
					trial_img: '/icons/Character/TransparentIllustration/T_TransparentIllustration_15011_Skin_1.png',
				},
			},
		],
	};
	const result = collectCharacterImages({ characters: [character, { ...character, id: 15011, skills: [] }] }, blobs);
	assert.deepEqual(result.map(({ filename }) => filename).sort(), [
		'SilverPalace-Ashley-Bust.webp',
		'SilverPalace-Ashley-FullBody-NightOfEnchantment.webp',
		'SilverPalace-Ashley-FullBody.webp',
		'SilverPalace-Ashley-Portrait-NightOfEnchantment.webp',
	]);
	assert.equal(result.find(({ filename }) => filename === image.filename)?.path, image.path);
	assert.equal(result.find(({ filename }) => filename.includes('NightOfEnchantment'))?.skinId, 101501001);
	assert.ok(result.every(({ category }) => category === '厄什栗'));
	assert.equal(fileDescription(image), '== 文件说明 ==\n[[分类:厄什栗]]\n== 授权协议 ==\n{{Copyright}}');
	assert.throws(() => collectCharacterImages({ characters: [character] }, new Map()), /Missing or invalid upstream image/u);
});

test('uses separate protagonist categories and disambiguates the two existing collisions', () => {
	const characters = [
		{ id: 1001, zh: '雾宁', en: 'Munin' },
		{ id: 1002, zh: '海基', en: 'Hugin' },
		{ id: 1005, zh: '格林', en: 'Grimm' },
		{ id: 1014, zh: '菲斯', en: 'Feys' },
	].map(({ id, zh, en }) => ({ id, names: { zh, en }, skills: [1], icons: { trial_img: `/icons/Character/${relative}.png` } }));
	const path = `${root + relative }.webp`;
	const result = collectCharacterImages({ characters }, new Map([ [path, { path, sha: hash, size: 100 }] ]));
	assert.deepEqual(Object.fromEntries(result.map(({ characterId, category }) => [characterId, category])), {
		1001: '雾宁', 1002: '海基', 1005: '格林(白银之城)', 1014: '菲斯(白银之城)',
	});
});

test('skips matching bytes and protects untracked, changed or deleted files', () => {
	const title = `File:${image.filename}`;
	const current = { user: bot, comment: fileDescription(image).replaceAll('\n', ' '), sha1: otherHash };
	const existing = { title, imageinfo: [current] };
	const last = { managed: true, blob: hash, sha1: otherHash };
	const changed = { ...image, sha: otherHash };
	assert.equal(decideImage(image, { title, missing: true }, bot), 'new');
	assert.equal(decideImage(image, { title, missing: true }, bot, last), 'conflict');
	assert.equal(decideImage(image, existing, bot, last), 'unchanged');
	assert.equal(decideImage(changed, existing, bot, last), 'inspect');
	assert.equal(decideImage(changed, existing, bot, last, otherHash), 'unchanged');
	assert.equal(decideImage(changed, existing, bot, last, hash), 'update');
	assert.equal(decideImage(changed, existing, bot, { ...last, managed: false }, hash), 'conflict');
	assert.equal(decideImage(changed, existing, bot, { ...last, sha1: hash }, hash), 'conflict');
	assert.equal(decideImage(changed, existing, 'someone else', last, hash), 'conflict');
	assert.equal(decideImage(image, { ...existing, redirect: true }, bot, last), 'conflict');
	assert.equal(decideImage(image, existing, bot, undefined, hash), 'conflict');
	assert.equal(decideImage(image, existing, bot, undefined, otherHash), 'unchanged');
	assert.ok(ownedUpload(image, current, bot));
	assert.ok(!ownedUpload(image, { ...current, comment: 'other' }, bot));
	assert.ok(!ownedUpload(image, current, 'someone else'));
	assert.deepEqual(parseState(JSON.stringify({ [image.filename]: last })), { [image.filename]: last });
	assert.throws(() => parseState('{"SilverPalace-test.webp":{}}'), /checkpoint/u);
});

test('verifies exact Git blob content and WebP header before upload', () => {
	const bytes = Buffer.from('RIFF1234WEBPpayload');
	const blob = { path: image.path, size: bytes.length, sha: gitBlobSha(bytes) };
	validateImageBytes(bytes, blob);
	assert.notEqual(fileSha(bytes), blob.sha);
	assert.throws(() => validateImageBytes(bytes, { ...blob, sha: hash }), /verification/u);
});
