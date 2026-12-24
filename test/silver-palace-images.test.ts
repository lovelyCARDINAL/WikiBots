import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { MediaWikiApiError } from 'wiki-saikou';
import { collectCharacterImages, collectImages, decideImage, fileDescription, fileSha, gitBlobSha, isUploadQueued, parseState, validateImageBytes, type CharacterImage, type SourceBlob } from '#moegirl/lib/silver-palace-images.ts';

const hash = 'a'.repeat(40);
const otherHash = 'b'.repeat(40);
const root = 'wiki/public/icons/Character/';
const relative = 'TransparentIllustration/T_TransparentIllustration_1501';
const image: CharacterImage = {
	path: `${root + relative }-full.webp`,
	sha: hash,
	size: 100,
	characterId: 1501,
	categories: ['厄什栗'],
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
	assert.ok(result.every(({ categories }) => categories[0] === '厄什栗'));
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
	assert.deepEqual(Object.fromEntries(result.map(({ characterId, categories }) => [characterId, categories[0]])), {
		1001: '雾宁', 1002: '海基', 1005: '格林(白银之城)', 1014: '菲斯(白银之城)',
	});
});

test('skips matching bytes, updates all matching filenames and rejects unsafe destinations', () => {
	const title = `File:${image.filename}`;
	const existing = { title, imageinfo: [{ sha1: otherHash }] };
	const last = { blob: hash, sha1: otherHash };
	const changed = { ...image, sha: otherHash };
	assert.equal(decideImage(image, { title, missing: true }), 'new');
	assert.equal(decideImage(image, { title, missing: true }, last), 'unchanged');
	assert.equal(decideImage(image, { title, imageinfo: [{ sha1: hash }] }, last), 'unchanged');
	assert.equal(decideImage(image, existing, last), 'unchanged');
	assert.equal(decideImage(changed, existing, last), 'inspect');
	assert.equal(decideImage(changed, existing, last, otherHash), 'unchanged');
	assert.equal(decideImage(changed, existing, last, hash), 'update');
	assert.equal(decideImage(changed, existing, { ...last, sha1: hash }, hash), 'update');
	assert.equal(decideImage(changed, existing, undefined, hash), 'update');
	assert.equal(decideImage(changed, { ...existing, redirect: true }, last), 'conflict');
	assert.equal(decideImage(changed, { title }, last), 'conflict');
	assert.equal(decideImage(changed, { title, imageinfo: [{}] }, last), 'conflict');
	assert.equal(decideImage(image, existing, undefined, otherHash), 'unchanged');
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

test('collects shared personas, memoir variants, motives and named locations', () => {
	const bust = '/icons/Character/CharacterBust/Bust.png';
	const shared = '/icons/ConstellationArt/Munin/shared.png';
	const female = '/icons/AffinityUI/Photo/Female.png';
	const male = '/icons/AffinityUI/Photo/Male.png';
	const weapon = '/icons/Character/CharacterWeapon/Weapon.png';
	const background = '/icons/Character/Bg/Bg.png';
	const ascended = '/icons/Character/CharacterWeapon/Ascended.png';
	const locationPath = '/icons/AffinityUI/OutDoor/Loc.png';
	const identityPath = '/icons/Character/CharacterAcquisition/icon_complex_career_05.png';
	const elementPath = '/icons/Character/CharacterElement/icon_attribute_fire.png';
	const identities = [{ names: { en: 'Hero' }, new_icon: identityPath }];
	const elements = [{ names: { en: 'Ignis' }, icon: elementPath }];
	const paths = [identityPath, elementPath, bust, shared, female, male, weapon, background, ascended, locationPath, '/icons/ConstellationArt/Munin/first.png', '/icons/ConstellationArt/Hugin/first.png'];
	const blobs = new Map<string, SourceBlob>(paths.map((path) => {
		const webp = `wiki/public${path.replace('.png', '-full.webp')}`;
		return [webp, { path: webp, sha: hash, size: 100 }];
	}));
	const characters = [ [1001, '雾宁', 'Munin'], [1002, '海基', 'Hugin'] ].map(([id, zh, en]) => ({
		id, names: { zh, en }, icons: { card: bust }, skills: [1],
		persona: [{ point: 1, art: `/icons/ConstellationArt/${en}/first.png` }, { point: 2, art: shared }, { point: 3, art: shared }],
		bio: id === 1001 ? { memoirs: [
			{ id: 1, source_name: { en: 'Well done, Alf.' }, female_img: female, male_img: male },
			{ id: 2, source_name: { en: 'Good night!' }, female_img: female, male_img: female },
		] } : null,
	}));
	const motives = [{ ID: 1, Name: { en: 'Coin Mystery' }, IconPath: weapon, ArtworkPath: background, BreakSkin: { IconPath: ascended, ArtworkPath: null, SurfacePath: '/ignored.png' } }];
	const locations = [
		{ id: 1, name: { zh: '传声管咖啡厅', en: 'Voicepipe Café' }, bg: locationPath },
		{ id: 2, name: { zh: '？？？', en: '???' }, bg: '/ignored.png' },
	];
	const result = collectImages({ characters, affinity_locations: locations, identities, elements }, { motives }, blobs);
	assert.deepEqual(result.map(({ filename }) => filename), [
		'SilverPalace-Detective-Persona.webp',
		'SilverPalace-Element-Ignis.webp',
		'SilverPalace-Hugin-Bust.webp',
		'SilverPalace-Hugin-Persona-1.webp',
		'SilverPalace-Identity-Hero.webp',
		'SilverPalace-Location-VoicepipeCafe.webp',
		'SilverPalace-Motive-CoinMystery-Artwork.webp',
		'SilverPalace-Motive-CoinMystery-Icon-Ascended.webp',
		'SilverPalace-Motive-CoinMystery-Icon.webp',
		'SilverPalace-Munin-Bust.webp',
		'SilverPalace-Munin-Memoir-GoodNight.webp',
		'SilverPalace-Munin-Memoir-WellDoneAlf-Hugin.webp',
		'SilverPalace-Munin-Memoir-WellDoneAlf-Munin.webp',
		'SilverPalace-Munin-Persona-1.webp',
	]);
	assert.equal(fileDescription(result[0]!), '== 文件说明 ==\n[[分类:雾宁]]\n[[分类:海基]]\n== 授权协议 ==\n{{Copyright}}');
	assert.deepEqual(result.find(({ filename }) => filename.includes('Motive'))?.categories, ['白银之城动机']);
	assert.deepEqual(result.find(({ filename }) => filename.includes('Location'))?.categories, ['白银之城地点']);
	assert.deepEqual(result.find(({ filename }) => filename.includes('Identity'))?.categories, ['白银之城标志']);
	assert.ok(result.every(({ path }) => path.endsWith('-full.webp')));
	const duplicates = collectImages({ characters, affinity_locations: locations, identities, elements }, { motives: [...motives, { ...motives[0], ID: 2 }] }, blobs);
	assert.ok(duplicates.some(({ filename }) => filename === 'SilverPalace-Motive-CoinMystery-1-Icon.webp'));
	assert.ok(duplicates.some(({ filename }) => filename === 'SilverPalace-Motive-CoinMystery-2-Icon.webp'));
	assert.ok(!duplicates.some(({ filename }) => filename === 'SilverPalace-Motive-CoinMystery-Icon.webp'));
	const detectiveMotives = collectImages({ characters, affinity_locations: locations, identities, elements }, {
		motives: [{ ...motives[0], ID: 12041002 }, { ...motives[0], ID: 12041003 }],
	}, blobs);
	assert.ok(detectiveMotives.some(({ filename }) => filename === 'SilverPalace-Motive-CoinMystery-Icon-Ascended-Munin.webp'));
	assert.ok(detectiveMotives.some(({ filename }) => filename === 'SilverPalace-Motive-CoinMystery-Icon-Hugin.webp'));
});

test('recognizes only the Moderation successful-upload queue code', () => {
	const queued = { code: 'moderation-image-queued', text: '图片已提交审核，请耐心等待通过后即可被其他用户看到。' };
	const denied = { code: 'permissiondenied', text: 'Permission denied' };
	assert.equal(isUploadQueued(new MediaWikiApiError([queued])), true);
	assert.equal(isUploadQueued(new MediaWikiApiError([denied])), false);
	assert.equal(isUploadQueued(new MediaWikiApiError([queued, denied])), false);
	assert.equal(isUploadQueued(new Error(queued.text)), false);
});
