export const GAME_CATEGORY = '白银之城';
export const ROLE_CATEGORY = `${GAME_CATEGORY}角色`;
export const MOTIVE_CATEGORY = `${GAME_CATEGORY}动机`;
export const LOCATION_CATEGORY = `${GAME_CATEGORY}地点`;
export const SYMBOL_CATEGORY = `${GAME_CATEGORY}标志`;
export const SHA_PATTERN = /^[0-9a-f]{40}$/u;

// Two undifferentiated categories already contain images of unrelated characters.
const DISAMBIGUATED_CHARACTERS = new Set([1005, 1014]);

const ICON_TYPES = {
	card: ['Bust', 'CharacterBust'],
	character_img: ['Gacha', 'GachaResultCharacter'],
	character_portrait: ['Portrait', 'GachaResultCharacter'],
	unlock_illustration: ['Portrait', 'GachaResultCharacter'],
	trial_img: ['FullBody', 'TransparentIllustration'],
} as const;

export interface LocalizedName {
	zh: string;
	en: string;
}

interface Skin {
	id: number;
	names: LocalizedName;
	is_default: boolean;
	icons: Record<string, string | null>;
}

export interface Character {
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

export function englishFilenamePart(name: string): string {
	const part = name.trim().split(/\s+/u).map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join('');
	if (!/^[A-Za-z0-9][A-Za-z0-9'-]*$/u.test(part)) {
		throw new Error(`Invalid English filename component: ${name}`);
	}
	return part;
}

function validateCategory(name: string): string {
	if (!name || name.length > 120 || name !== name.trim() || /[:#[\]{}|<>\r\n]/u.test(name)) {
		throw new Error(`Invalid character category: ${name}`);
	}
	return name;
}

export function characterCategory(character: Character): string {
	return validateCategory(DISAMBIGUATED_CHARACTERS.has(character.id) ? `${character.names.zh}(${GAME_CATEGORY})` : character.names.zh);
}

export function sourceImage(path: string, directory: string, blobs: ReadonlyMap<string, SourceBlob>): SourceBlob {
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

interface CharacterArtContext {
	characterId: number;
	characterName: string;
	category: string;
	blobs: ReadonlyMap<string, SourceBlob>;
}

function isVariantIcon(key: string, skin: Skin | undefined): boolean {
	return skin ? key !== 'character_img' && key !== 'character_portrait' : key !== 'unlock_illustration';
}

function* collectVariantImages(context: CharacterArtContext, icons: Character['icons'], skin: Skin | undefined): Generator<CharacterImage> {
	const { characterId, characterName, category, blobs } = context;
	const skinSuffix = skin ? `-${englishFilenamePart(skin.names.en)}` : '';
	if (!icons || typeof icons !== 'object') {
		throw new Error(`Missing icons for character ${characterId}`);
	}
	for (const [key, [type, directory] ] of Object.entries(ICON_TYPES)) {
		if (!isVariantIcon(key, skin)) {
			continue;
		}
		const path = icons[key];
		if (!path) {
			continue;
		}
		const blob = sourceImage(path, `Character/${directory}`, blobs);
		const filename = `SilverPalace-${characterName}-${type}${skinSuffix}.webp`;
		yield { ...blob, characterId, ...skin && { skinId: skin.id }, categories: [category], filename };
	}
}

function addCharacterImage(images: Map<string, CharacterImage>, image: CharacterImage): void {
	const normalized = image.filename.toLowerCase();
	const previous = images.get(normalized);
	if (previous && (previous.path !== image.path || previous.categories[0] !== image.categories[0] || previous.characterId !== image.characterId || previous.skinId !== image.skinId)) {
		throw new Error(`Filename collision: ${image.filename}`);
	}
	images.set(normalized, image);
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
		const context = {
			characterId: character.id,
			characterName: englishFilenamePart(character.names.en),
			category: characterCategory(character),
			blobs,
		};
		const variants = [
			{ icons: character.icons, skin: undefined },
			...(character.skins ?? []).filter((skin) => !skin.is_default).map((skin) => ({ icons: skin.icons, skin })),
		];
		for (const { icons, skin } of variants) {
			for (const image of collectVariantImages(context, icons, skin)) {
				addCharacterImage(images, image);
			}
		}
	}
	if (!images.size) {
		throw new Error('No eligible upstream character images');
	}
	return [...images.values()].sort((a, b) => a.filename.localeCompare(b.filename, 'en'));
}
