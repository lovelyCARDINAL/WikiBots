import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

export const SOURCE_REPOSITORY = 'mc-ctrl/SilverPalaceWiki';
export const GAME_CATEGORY = '白银之城';
export const ROLE_CATEGORY = `${GAME_CATEGORY}角色`;
export const MOTIVE_CATEGORY = `${GAME_CATEGORY}动机`;
export const LOCATION_CATEGORY = `${GAME_CATEGORY}地点`;
export const SYMBOL_CATEGORY = `${GAME_CATEGORY}标志`;
const SHA_PATTERN = /^[0-9a-f]{40}$/u;

// Two undifferentiated categories already contain images of unrelated characters.
const CATEGORY_OVERRIDES: Readonly<Record<number, string>> = {
	1001: '雾宁',
	1002: '海基',
	1005: '格林(白银之城)',
	1014: '菲斯(白银之城)',
};

const MOTIVE_VARIANTS: Readonly<Record<number, string>> = {
	12041002: '-Munin',
	12041003: '-Hugin',
};

const ICON_TYPES = {
	card: ['Bust', 'CharacterBust'],
	character_img: ['Gacha', 'GachaResultCharacter'],
	character_portrait: ['Portrait', 'GachaResultCharacter'],
	unlock_illustration: ['Portrait', 'GachaResultCharacter'],
	trial_img: ['FullBody', 'TransparentIllustration'],
} as const;

interface LocalizedName {
	zh: string;
	en: string;
}

interface Skin {
	id: number;
	names: LocalizedName;
	is_default: boolean;
	icons: Record<string, string | null>;
}

interface Character {
	id: number;
	names: LocalizedName;
	icons: Record<string, string | null>;
	skills: unknown[];
	skins?: Skin[];
	persona?: Array<{ point: number; art: string }>;
	bio?: { memoirs?: Array<{ id: number; source_name: LocalizedName; female_img: string; male_img: string }> } | null;
}

export interface SourceBlob {
	path: string;
	sha: string;
	size: number;
}

export interface CharacterImage extends SourceBlob {
	characterId?: number;
	skinId?: number;
	categories: string[];
	filename: string;
}

export interface WikiImage {
	sha1?: string;
	user?: string;
	comment?: string;
}

export interface WikiFile {
	title: string;
	missing?: boolean;
	redirect?: boolean;
	imageinfo?: WikiImage[];
}

function englishFilenamePart(name: string): string {
	const part = name.trim().split(/\s+/u).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
	if (!/^[A-Za-z0-9][A-Za-z0-9'-]*$/u.test(part)) {
		throw new Error(`Invalid English filename component: ${name}`);
	}
	return part;
}

function validateCategory(name: string): string {
	if (!name || name.length > 120 || name.includes(':') || name.includes('#') || name !== name.trim() || /[[\]{}|<>\r\n]/u.test(name)) {
		throw new Error(`Invalid character category: ${name}`);
	}
	return name;
}

function sourceImage(path: string, directory: string, blobs: ReadonlyMap<string, SourceBlob>): SourceBlob {
	const prefix = `/icons/${directory}/`;
	if (!path.startsWith(prefix) || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:png|webp)$/u.test(path.slice(prefix.length))) {
		throw new Error(`Unexpected character image path: ${path}`);
	}
	const webp = `wiki/public${path.replace(/\.(?:png|webp)$/u, '.webp')}`;
	// The source publishes separate display and full-resolution variants. Only import the latter.
	const result = blobs.get(webp.replace(/\.webp$/u, '-full.webp')) ?? blobs.get(webp);
	if (!result || !SHA_PATTERN.test(result.sha) || !Number.isSafeInteger(result.size) || result.size <= 0) {
		throw new Error(`Missing or invalid upstream image: ${webp}`);
	}
	return result;
}

/** Match the JSON's exact character/skin icon paths against a pinned repository tree. */
export function collectCharacterImages(data: unknown, blobs: ReadonlyMap<string, SourceBlob>): CharacterImage[] {
	const characters = (data as { characters?: Character[] } | null)?.characters;
	if (!Array.isArray(characters) || !characters.length) {
		throw new Error('Missing upstream characters array');
	}

	const images = new Map<string, CharacterImage>();
	for (const character of characters) {
		if (!Array.isArray(character.skills)) {
			throw new Error(`Invalid skills for character ${character.id}`);
		}
		// Same active-character criterion used by the upstream wiki. Exclude internal IDs,
		// such as the Ashley variant 15011, whose art is referenced by the real skin records.
		if (!character.skills.length) {
			continue;
		}
		const characterName = englishFilenamePart(character.names.en);
		const category = validateCategory(CATEGORY_OVERRIDES[character.id] ?? character.names.zh);
		const variants = [
			{ icons: character.icons, skin: undefined },
			...(character.skins ?? []).filter((skin) => !skin.is_default).map((skin) => ({ icons: skin.icons, skin })),
		];
		for (const { icons, skin } of variants) {
			const skinSuffix = skin ? `-${englishFilenamePart(skin.names.en)}` : '';
			if (!icons || typeof icons !== 'object') {
				throw new Error(`Missing icons for character ${character.id}`);
			}
			for (const [key, [type, directory] ] of Object.entries(ICON_TYPES)) {
				if (skin ? key === 'character_img' || key === 'character_portrait' : key === 'unlock_illustration') {
					continue;
				}
				const path = icons[key];
				if (!path) {
					continue;
				}
				const blob = sourceImage(path, `Character/${directory}`, blobs);
				const filename = `SilverPalace-${characterName}-${type}${skinSuffix}.webp`;
				const image = { ...blob, characterId: character.id, ...skin && { skinId: skin.id }, categories: [category], filename };
				const normalized = filename.toLowerCase();
				const previous = images.get(normalized);
				if (previous && (previous.path !== image.path || previous.categories[0] !== image.categories[0] || previous.characterId !== image.characterId || previous.skinId !== image.skinId)) {
					throw new Error(`Filename collision: ${filename}`);
				}
				images.set(normalized, image);
			}
		}
	}
	if (!images.size) {
		throw new Error('No eligible upstream character images');
	}
	return [...images.values()].sort((a, b) => a.filename.localeCompare(b.filename, 'en'));
}

interface MotiveArt {
	IconPath?: string | null;
	ArtworkPath?: string | null;
}

interface Motive extends MotiveArt {
	ID: number;
	Name: LocalizedName;
	BreakSkin?: MotiveArt | null;
}

interface Identity {
	names: LocalizedName;
	new_icon: string;
}

interface Element {
	names: LocalizedName;
	icon: string;
}

interface Location {
	id: number;
	name: LocalizedName;
	bg: string;
}

function cleanEnglishName(name: string): string {
	// Normalize Latin accents and omit punctuation that is not usable in wiki filenames.
	return englishFilenamePart(name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/&/gu, ' And ').replace(/[^A-Za-z0-9' -]+/gu, ' '));
}

function characterCategory(character: Character): string {
	return validateCategory(CATEGORY_OVERRIDES[character.id] ?? character.names.zh);
}

/** Collect the selected art types from their explicit relationships in the game data. */
export function collectImages(data: unknown, motiveData: unknown, blobs: ReadonlyMap<string, SourceBlob>): CharacterImage[] {
	const images = collectCharacterImages(data, blobs);
	const { characters, affinity_locations: locations, identities, elements } = data as {
		characters: Character[];
		affinity_locations: Location[];
		identities: Identity[];
		elements: Element[];
	};
	const { motives } = motiveData as { motives: Motive[] };
	if (!Array.isArray(motives) || !motives.length || !Array.isArray(locations) || !locations.length || !Array.isArray(identities) || !identities.length || !Array.isArray(elements) || !elements.length) {
		throw new Error('Missing upstream motive, location, identity or element data');
	}
	const add = (filename: string, categories: string[], path: string, directory: string) => {
		images.push({ ...sourceImage(path, directory, blobs), filename: `SilverPalace-${filename}.webp`, categories });
	};
	const personas = new Map<string, Map<Character, number[]>>();
	for (const character of characters.filter(({ skills }) => skills.length)) {
		const name = englishFilenamePart(character.names.en);
		const categories = [characterCategory(character)];
		if (!Array.isArray(character.persona) || !character.persona.length) {
			throw new Error(`Missing persona data: ${character.id}`);
		}
		for (const { point, art } of character.persona) {
			if (!Number.isInteger(point) || point < 1 || !art) {
				throw new Error(`Invalid persona data: ${character.id}`);
			}
			const roles = personas.get(art) ?? new Map<Character, number[]>();
			const points = roles.get(character) ?? [];
			points.push(point);
			roles.set(character, points);
			personas.set(art, roles);
		}
		// Identical female/male CGs produce just one image.
		for (const { source_name, female_img, male_img } of character.bio?.memoirs ?? []) {
			const base = `${name}-Memoir-${cleanEnglishName(source_name.en)}`;
			if (female_img && female_img === male_img) {
				add(base, categories, female_img, 'AffinityUI/Photo');
			} else {
				if (female_img) {
					add(`${base}-Munin`, categories, female_img, 'AffinityUI/Photo');
				}
				if (male_img) {
					add(`${base}-Hugin`, categories, male_img, 'AffinityUI/Photo');
				}
			}
		}
	}
	for (const [path, roles] of personas) {
		const entries = [...roles];
		if (entries.length === 1) {
			const [character, points] = entries[0]!;
			const suffix = points.length === 1 ? `-${points[0]}` : '';
			add(`${englishFilenamePart(character.names.en)}-Persona${suffix}`, [characterCategory(character)], path, 'ConstellationArt');
		} else if (entries.length === 2 && entries.every(([{ id }]) => id === 1001 || id === 1002)) {
			add('Detective-Persona', entries.sort(([a], [b]) => a.id - b.id).map(([character]) => characterCategory(character)), path, 'ConstellationArt');
		} else {
			throw new Error(`Unexpected shared persona art: ${path}`);
		}
	}
	const motiveNames = motives.map(({ Name }) => cleanEnglishName(Name.en));
	for (const [index, motive] of motives.entries()) {
		const name = motiveNames[index]!;
		const duplicate = motiveNames.some((other, otherIndex) => otherIndex !== index && other.toLowerCase() === name.toLowerCase());
		const variant = MOTIVE_VARIANTS[motive.ID] ?? '';
		const base = `Motive-${name}${duplicate && !variant ? `-${motive.ID}` : ''}`;
		for (const [art, suffix] of [ [motive, ''], [motive.BreakSkin, '-Ascended'] ] as const) {
			if (art?.IconPath) {
				add(`${base}-Icon${suffix}${variant}`, [MOTIVE_CATEGORY], art.IconPath, 'Character/CharacterWeapon');
			}
			if (art?.ArtworkPath) {
				add(`${base}-Artwork${suffix}${variant}`, [MOTIVE_CATEGORY], art.ArtworkPath, 'Character/Bg');
			}
		}
	}
	for (const location of locations) {
		if (location.name.zh === '？？？' && location.name.en === '???') {
			continue;
		}
		add(`Location-${cleanEnglishName(location.name.en)}`, [LOCATION_CATEGORY], location.bg, 'AffinityUI/OutDoor');
	}
	for (const { names, new_icon } of identities) {
		if (!/\/icon_complex_career_\d+\.png$/u.test(new_icon)) {
			throw new Error(`Unexpected identity emblem: ${new_icon}`);
		}
		add(`Identity-${cleanEnglishName(names.en)}`, [SYMBOL_CATEGORY], new_icon, 'Character/CharacterAcquisition');
	}
	for (const { names, icon } of elements) {
		if (!/\/icon_attribute_(?:fire|ice|thunder|gravity|radiation|burst|corrosion)\.png$/u.test(icon)) {
			throw new Error(`Unexpected element icon: ${icon}`);
		}
		add(`Element-${cleanEnglishName(names.en)}`, [SYMBOL_CATEGORY], icon, 'Character/CharacterElement');
	}
	const names = new Set<string>();
	for (const { filename } of images) {
		const key = filename.toLowerCase();
		if (names.has(key)) {
			throw new Error(`Filename collision: ${filename}`);
		}
		names.add(key);
	}
	return images.sort((a, b) => a.filename.localeCompare(b.filename, 'en'));
}

export function fileDescription(image: CharacterImage): string {
	return `== 文件说明 ==\n${image.categories.map((category) => `[[分类:${category}]]`).join('\n')}\n== 授权协议 ==\n{{Copyright}}`;
}

export function gitBlobSha(bytes: Uint8Array): string {
	return createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex');
}

export function fileSha(bytes: Uint8Array): string {
	return createHash('sha1').update(bytes).digest('hex');
}

export function validateImageBytes(bytes: Uint8Array, image: SourceBlob): void {
	const header = Buffer.from(bytes.subarray(0, 12));
	if (bytes.byteLength !== image.size || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WEBP' || gitBlobSha(bytes) !== image.sha) {
		throw new Error(`Upstream WebP failed size, format or blob hash verification: ${image.path}`);
	}
}

export type ImageDecision = 'new' | 'unchanged' | 'update' | 'inspect' | 'conflict';

export interface Checkpoint {
	blob: string;
	sha1: string;
	managed: boolean;
}

export function parseState(content: string): Record<string, Checkpoint> {
	const state = JSON.parse(content);
	if (!state || typeof state !== 'object' || Array.isArray(state) || !Object.entries(state).every(([name, record]) => {
		const entry = record as Checkpoint | null;
		return name.startsWith('SilverPalace-') && name.endsWith('.webp') && entry && SHA_PATTERN.test(entry.blob) && SHA_PATTERN.test(entry.sha1) && typeof entry.managed === 'boolean';
	})) {
		throw new Error('Invalid Silver Palace sync checkpoint');
	}
	return state;
}

// MediaWiki can replace line breaks in edit summaries with spaces.
export function ownedUpload(image: CharacterImage, current: WikiImage, bot: string): boolean {
	return current.user === bot && current.comment?.replace(/\s+/gu, ' ').trim() === fileDescription(image).replace(/\s+/gu, ' ');
}

export function decideImage(image: CharacterImage, page: WikiFile, bot: string, last?: Checkpoint, downloadedSha?: string): ImageDecision {
	if (page.redirect) {
		return 'conflict';
	}
	const current = page.imageinfo?.[0];
	if (!current) {
		return page.missing && !last ? 'new' : 'conflict';
	}
	if (!current.sha1) {
		return 'conflict';
	}
	if (last?.blob === image.sha && last.sha1 === current.sha1) {
		return 'unchanged';
	}
	if (!downloadedSha) {
		return 'inspect';
	}
	if (current.sha1 === downloadedSha) {
		return 'unchanged';
	}
	return last?.managed && last.sha1 === current.sha1 && current.user === bot ? 'update' : 'conflict';
}
