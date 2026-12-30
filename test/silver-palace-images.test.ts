import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { test } from 'node:test';
import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { uploadAndConfirmImage, uploadImage, prepareImageCategories } from '#moegirl/lib/silver-palace-commons.ts';
import { collectCharacterImages, collectImages, decideImage, fileDescription, fileSha, gitBlobSha, isUploadQueued, parseState, validateImageBytes, type CharacterImage, type SourceBlob } from '#moegirl/lib/silver-palace-images.ts';
import { syncImage } from '#moegirl/lib/silver-palace-sync.ts';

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

test('rejects malformed categories and distinguishes genuine image filename collisions', () => {
	const path = `${root + relative}.webp`;
	const blobs = new Map([ [path, { path, sha: hash, size: 100 }] ]);
	const character = {
		id: 1501,
		names: { zh: '厄什栗', en: 'Ashley' },
		skills: [1],
		icons: { trial_img: `/icons/Character/${relative}.png` },
	};
	for (const invalid of ['', ' 厄什栗', '厄什栗 ', 'a'.repeat(121), 'a:b', 'a#b', 'a[b', 'a]b', 'a{b', 'a}b', 'a|b', 'a<b', 'a>b', 'a\rb', 'a\nb']) {
		assert.throws(() => collectCharacterImages({ characters: [{ ...character, names: { ...character.names, zh: invalid } }] }, blobs), /Invalid character category/u);
	}
	assert.equal(collectCharacterImages({ characters: [character, character] }, blobs).length, 1);
	assert.throws(() => collectCharacterImages({ characters: [character, { ...character, id: 1502 }] }, blobs), /Filename collision/u);
	assert.throws(() => collectCharacterImages({ characters: [character, { ...character, names: { ...character.names, zh: '另一个角色' } }] }, blobs), /Filename collision/u);
});

test('rejects each missing or empty upstream art collection before processing personas', () => {
	const path = `${root + relative}.webp`;
	const blobs = new Map([ [path, { path, sha: hash, size: 100 }] ]);
	const source = {
		characters: [{
			id: 1501,
			names: { zh: '厄什栗', en: 'Ashley' },
			skills: [1],
			icons: { trial_img: `/icons/Character/${relative}.png` },
		}],
		affinity_locations: [{}],
		identities: [{}],
		elements: [{}],
	};
	for (const key of ['affinity_locations', 'identities', 'elements']) {
		for (const invalid of [undefined, [], null, {}]) {
			assert.throws(() => collectImages({ ...source, [key]: invalid }, { motives: [{}] }, blobs), /Missing upstream motive, location, identity or element data/u);
		}
	}
	for (const invalid of [undefined, [], null, {}]) {
		assert.throws(() => collectImages(source, { motives: invalid }, blobs), /Missing upstream motive, location, identity or element data/u);
	}
});

const title = `File:${image.filename}`;
const bytes = Buffer.from('RIFF1234WEBPpayload');
const uploadSuccess = { upload: { result: 'Success' } };
const uploadWarning = { upload: { result: 'Warning', filekey: 'temporary-key', warnings: { exists: image.filename } } };

function uploadMock(response: unknown, current: Record<string, unknown> = {}) {
	const writes: (MwApiParams | FormData)[] = [];
	const reads: MwApiParams[] = [];
	const api = {
		post: (params: MwApiParams) => {
			reads.push(params);
			return Promise.resolve({ data: { query: { pages: [{ title, ...current }] } } });
		},
		postWithToken: (_token: string, params: MwApiParams | FormData) => {
			writes.push(params);
			if (response instanceof Error) {
				return Promise.reject(response);
			}
			return Promise.resolve({ data: writes.length === 1 ? response : uploadSuccess });
		},
	} as unknown as MediaWikiApi;
	return { api, reads, writes };
}

test('only confirms exact-title upload warnings with an unchanged destination SHA', async () => {
	const { api, reads, writes } = uploadMock(uploadWarning, { imageinfo: [{ sha1: hash }] });
	await uploadImage(api, image, bytes, hash);
	assert.equal(reads.length, 1);
	assert.equal(writes.length, 2);
	assert.ok(writes[0] instanceof FormData);
	assert.equal(writes[0].get('ignorewarnings'), null);
	assert.equal(writes[0].get('filename'), image.filename);
	assert.equal((writes[1] as MwApiParams).ignorewarnings, true);
	assert.equal((writes[1] as MwApiParams).filekey, 'temporary-key');

	const rejected = [
		{ response: uploadWarning, expectedSha: undefined, page: {} },
		{ response: { upload: { ...uploadWarning.upload, warnings: { exists: image.filename, duplicate: ['Other.webp'] } } }, expectedSha: hash, page: {} },
		{ response: { upload: { ...uploadWarning.upload, warnings: { exists: 'Other.webp' } } }, expectedSha: hash, page: {} },
		{ response: { upload: { ...uploadWarning.upload, filekey: undefined } }, expectedSha: hash, page: {} },
		{ response: uploadWarning, expectedSha: hash, page: { imageinfo: [{ sha1: otherHash }] } },
		{ response: uploadWarning, expectedSha: hash, page: { redirect: true, imageinfo: [{ sha1: hash }] } },
	];
	for (const { response, expectedSha, page } of rejected) {
		const mock = uploadMock(response, page);
		await assert.rejects(uploadImage(mock.api, image, bytes, expectedSha));
		assert.equal(mock.writes.length, 1);
	}
});

test('confirms normal upload revisions and recognizes moderated uploads without querying invisible files', async () => {
	const verification = { sha1: hash, botName: 'TestBot' };
	const uploaded = uploadMock(uploadSuccess, { imageinfo: [{ sha1: hash, user: 'TestBot' }] });
	await uploadAndConfirmImage(uploaded.api, image, bytes, verification);
	assert.equal(uploaded.reads.length, 1);
	for (const current of [
		{ imageinfo: [{ sha1: otherHash, user: 'TestBot' }] },
		{ imageinfo: [{ sha1: hash, user: 'SomeoneElse' }] },
		{},
	]) {
		await assert.rejects(uploadAndConfirmImage(uploadMock(uploadSuccess, current).api, image, bytes, verification), /未能确认上传结果/u);
	}
	const queued = { code: 'moderation-image-queued', text: 'Queued' };
	const moderation = uploadMock(new MediaWikiApiError([queued]));
	await uploadAndConfirmImage(moderation.api, image, bytes, verification);
	assert.equal(moderation.reads.length, 0);
	const denied = new MediaWikiApiError([queued, { code: 'permissiondenied', text: 'Denied' }]);
	await assert.rejects(uploadAndConfirmImage(uploadMock(denied).api, image, bytes, verification), denied);
});

test('shares category creation between concurrent images and does not use foreign categories', async () => {
	const writes: MwApiParams[] = [];
	const api = {
		postWithToken: (_token: string, params: MwApiParams) => {
			writes.push(params);
			return Promise.resolve({ data: { edit: { result: 'Success' } } });
		},
	} as unknown as MediaWikiApi;
	const pages = new Map([
		['Category:厄什栗', { title: 'Category:厄什栗', missing: true }],
		['Category:无关角色', { title: 'Category:无关角色', categories: [{ title: 'Category:Other' }] }],
		['Category:重定向', { title: 'Category:重定向', redirect: true }],
	]);
	const ready = new Map<string, Promise<boolean>>();
	assert.deepEqual(await Promise.all([
		prepareImageCategories(api, ['厄什栗'], pages, ready),
		prepareImageCategories(api, ['厄什栗'], pages, ready),
	]), [true, true]);
	assert.equal(writes.length, 1);
	assert.equal(writes[0].createonly, true);
	assert.equal(await prepareImageCategories(api, ['无关角色', '重定向'], pages, ready), false);
	assert.equal(writes.length, 1);
});

test('retains unchanged checkpoints and prevents writes after a preflight conflict', async () => {
	const mock = uploadMock(uploadSuccess, { imageinfo: [{ sha1: otherHash }] });
	let downloads = 0;
	const context = {
		api: mock.api,
		botName: 'TestBot',
		categories: new Map(['厄什栗'].map((category) => [`Category:${category}`, { title: `Category:${category}`, categories: [{ title: 'Category:白银之城角色' }] }])),
		categoryReady: new Map<string, Promise<boolean>>(),
		readImage: () => {
			downloads++;
			return Promise.resolve(bytes);
		},
	};
	assert.deepEqual(await syncImage(context, image, { title, missing: true }, { blob: image.sha, sha1: hash }), { decision: 'unchanged', checkpoint: undefined });
	assert.equal(downloads, 0);
	assert.equal((await syncImage(context, image, { title, redirect: true })).decision, 'conflict');
	assert.equal(downloads, 0);
	await assert.rejects(syncImage(context, image, { title, imageinfo: [{ sha1: hash }] }), /目标文件自预检后发生变化/u);
	assert.equal(downloads, 1);
	assert.equal(mock.writes.length, 0);
});

test('returns a fresh checkpoint when a destination becomes identical during preflight', async () => {
	const sha1 = fileSha(bytes);
	const mock = uploadMock(uploadSuccess, { imageinfo: [{ sha1 }] });
	const result = await syncImage({
		api: mock.api,
		botName: 'TestBot',
		categories: new Map([ ['Category:厄什栗', { title: 'Category:厄什栗', categories: [{ title: 'Category:白银之城角色' }] }] ]),
		categoryReady: new Map(),
		readImage: () => Promise.resolve(bytes),
	}, image, { title, imageinfo: [{ sha1: hash }] });
	assert.deepEqual(result, { decision: 'unchanged', checkpoint: { blob: image.sha, sha1 } });
	assert.equal(mock.reads.length, 1);
	assert.equal(mock.writes.length, 0);
});
