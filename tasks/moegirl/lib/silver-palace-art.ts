import {
	characterCategory,
	collectCharacterImages,
	englishFilenamePart,
	LOCATION_CATEGORY,
	MOTIVE_CATEGORY,
	sourceImage,
	SYMBOL_CATEGORY,
	type Character,
	type CharacterImage,
	type LocalizedName,
	type SourceBlob,
} from './silver-palace-character-art.ts';

const MOTIVE_VARIANTS: Readonly<Record<number, string>> = {
	12041002: '-Munin',
	12041003: '-Hugin',
};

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

type AddImage = (filename: string, categories: string[], path: string, directory: string) => void;
type PersonaPoints = Map<string, Map<Character, number[]>>;

function collectPersonaPoints(character: Character, personas: PersonaPoints): void {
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
}

function collectMemoirImages(character: Character, name: string, categories: string[], add: AddImage): void {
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

function collectPersonaImages(characters: Character[], add: AddImage): void {
	const personas: PersonaPoints = new Map();
	for (const character of characters.filter(({ skills }) => skills.length)) {
		const name = englishFilenamePart(character.names.en);
		const categories = [characterCategory(character)];
		collectPersonaPoints(character, personas);
		collectMemoirImages(character, name, categories, add);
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
}

function collectMotiveImages(motives: Motive[], add: AddImage): void {
	const motiveNames = motives.map(({ Name }) => cleanEnglishName(Name.en));
	const occurrences = new Map<string, number>();
	for (const name of motiveNames) {
		const key = name.toLowerCase();
		occurrences.set(key, (occurrences.get(key) ?? 0) + 1);
	}
	for (const [index, motive] of motives.entries()) {
		const name = motiveNames[index]!;
		const duplicate = (occurrences.get(name.toLowerCase()) ?? 0) > 1;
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
}

function collectLocationImages(locations: Location[], add: AddImage): void {
	for (const location of locations) {
		if (location.name.zh === '？？？' && location.name.en === '???') {
			continue;
		}
		add(`Location-${cleanEnglishName(location.name.en)}`, [LOCATION_CATEGORY], location.bg, 'AffinityUI/OutDoor');
	}
}

function collectSymbolImages(identities: Identity[], elements: Element[], add: AddImage): void {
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
}

const isNonemptyArray = (data: unknown): boolean => Array.isArray(data) && data.length > 0;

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
	if (![motives, locations, identities, elements].every(isNonemptyArray)) {
		throw new Error('Missing upstream motive, location, identity or element data');
	}
	const add: AddImage = (filename, categories, path, directory) => {
		images.push({ ...sourceImage(path, directory, blobs), filename: `SilverPalace-${filename}.webp`, categories });
	};
	collectPersonaImages(characters, add);
	collectMotiveImages(motives, add);
	collectLocationImages(locations, add);
	collectSymbolImages(identities, elements, add);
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

