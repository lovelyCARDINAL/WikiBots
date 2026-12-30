import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { MediaWikiApiError } from 'wiki-saikou';
import { SHA_PATTERN, type CharacterImage, type SourceBlob } from './silver-palace-character-art.ts';

export const SOURCE_REPOSITORY = 'mc-ctrl/SilverPalaceWiki';

export {
	collectCharacterImages,
	GAME_CATEGORY,
	LOCATION_CATEGORY,
	MOTIVE_CATEGORY,
	ROLE_CATEGORY,
	SYMBOL_CATEGORY,
	type CharacterImage,
	type SourceBlob,
} from './silver-palace-character-art.ts';
export { collectImages } from './silver-palace-art.ts';

export interface WikiImage {
	sha1?: string;
	user?: string;
}

export interface WikiFile {
	title: string;
	missing?: boolean;
	redirect?: boolean;
	imageinfo?: WikiImage[];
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
}

export function parseState(content: string): Record<string, Checkpoint> {
	const state = JSON.parse(content);
	if (!state || typeof state !== 'object' || Array.isArray(state) || !Object.entries(state).every(([name, record]) => {
		const entry = record as Checkpoint | null;
		return name.startsWith('SilverPalace-') && name.endsWith('.webp') && entry && SHA_PATTERN.test(entry.blob) && SHA_PATTERN.test(entry.sha1);
	})) {
		throw new Error('Invalid Silver Palace sync checkpoint');
	}
	return state;
}

export function decideImage(image: CharacterImage, page: WikiFile, last?: Checkpoint, downloadedSha?: string): ImageDecision {
	if (last?.blob === image.sha) {
		return 'unchanged';
	}
	if (page.redirect) {
		return 'conflict';
	}
	const current = page.imageinfo?.[0];
	if (!current) {
		return page.missing ? 'new' : 'conflict';
	}
	if (!current.sha1 || !SHA_PATTERN.test(current.sha1)) {
		return 'conflict';
	}
	if (!downloadedSha) {
		return 'inspect';
	}
	if (current.sha1 === downloadedSha) {
		return 'unchanged';
	}
	return 'update';
}

// Moderation reports successful queueing through a machine-readable API error.
export function isUploadQueued(error: unknown): boolean {
	return MediaWikiApiError.is(error) && error.errors.length > 0
		&& error.errors.every(({ code }) => code === 'moderation-image-queued');
}
