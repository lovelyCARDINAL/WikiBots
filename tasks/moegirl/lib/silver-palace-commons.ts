import { Buffer } from 'node:buffer';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { queryWithRetry, safePostWithToken } from '#lib/api/retry.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { recordPageChange } from '#lib/runtime/wikiWriteSummary.ts';
import {
	fileDescription,
	GAME_CATEGORY,
	isUploadQueued,
	LOCATION_CATEGORY,
	MOTIVE_CATEGORY,
	ROLE_CATEGORY,
	SYMBOL_CATEGORY,
	type CharacterImage,
	type WikiFile,
} from './silver-palace-images.ts';

export interface CategoryPage {
	title: string;
	missing?: boolean;
	redirect?: boolean;
	categories?: Array<{ title: string }>;
	categoryinfo?: { size: number };
}

export async function readPages<T extends { title: string }>(api: MediaWikiApi, titles: string[], params: MwApiParams): Promise<Map<string, T>> {
	const pages = new Map<string, T>();
	for (const batch of splitAndJoin(titles, 50)) {
		const { data } = await queryWithRetry<{ query?: { pages?: T[]; normalized?: Array<{ from: string; to: string }> } }>(api, {
			action: 'query',
			formatversion: 2,
			titles: batch,
			...params,
		}, { label: '白银之城角色文件查询' });
		if (!Array.isArray(data.query?.pages)) {
			throw new Error('Invalid MediaWiki page query response');
		}
		const normalized = new Map(data.query.normalized?.map(({ to, from }) => [to, from]));
		for (const page of data.query.pages) {
			pages.set(normalized.get(page.title) ?? page.title, page);
		}
	}
	for (const title of titles) {
		if (!pages.has(title)) {
			throw new Error(`No MediaWiki result for ${title}`);
		}
	}
	return pages;
}

export const readFiles = (api: MediaWikiApi, titles: string[]): Promise<Map<string, WikiFile>> => readPages(api, titles, {
	prop: 'info|imageinfo',
	iiprop: 'sha1|user',
	iilimit: 1,
});

async function prepareCategory(api: MediaWikiApi, page: CategoryPage, parent: string): Promise<boolean> {
	const { title } = page;
	if (page.redirect) {
		return false;
	}
	if (!page.missing) {
		// An unrelated existing category is never modified or used.
		return page.categories?.some(({ title: name }) => name.slice(name.indexOf(':') + 1).replaceAll('_', ' ') === parent) ?? false;
	}
	if (page.categoryinfo?.size) {
		// A red-linked category may already contain files unrelated to Silver Palace.
		const { data } = await queryWithRetry<{ query?: { categorymembers?: Array<{ title: string; ns: number }> }; continue?: unknown }>(api, {
			action: 'query',
			list: 'categorymembers',
			cmtitle: title,
			cmlimit: 500,
			cmprop: 'title',
			formatversion: 2,
		}, { label: title });
		const members = data.query?.categorymembers;
		if (data.continue || !members?.length || !members.every((member) => member.ns === 6 && member.title.slice(member.title.indexOf(':') + 1).startsWith('SilverPalace-'))) {
			return false;
		}
	}
	console.log(`创建分类：${title}`);
	const result = await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title,
		text: parent === ROLE_CATEGORY ? `{{虚拟角色/作|${GAME_CATEGORY}}}` : `[[分类:${GAME_CATEGORY}]]`,
		summary: '建立白银之城文件分类',
		createonly: true,
		bot: true,
		tags: 'Bot',
	}, { required: true });
	if (result) {
		recordPageChange('created', 'cm', title);
	}
	return Boolean(result);
}

interface UploadResponse {
	upload?: { result?: string; filekey?: string; warnings?: Record<string, unknown> };
}

/** New uploads honor every warning; an update may confirm only the expected exact-title collision. */
export async function uploadImage(api: MediaWikiApi, image: CharacterImage, bytes: Buffer, expectedSha?: string): Promise<void> {
	const fields = { action: 'upload', filename: image.filename, text: fileDescription(image), comment: `协议：Copyright，分类：${image.categories.map((category) => `[[:分类:${category}|${category}]]`).join('、')}`, watchlist: 'nochange', tags: 'Bot', assert: 'bot' };
	const form = new FormData();
	for (const [key, value] of Object.entries(fields)) {
		form.set(key, value);
	}
	form.set('file', new Blob([Uint8Array.from(bytes)], { type: 'image/webp' }), image.filename);
	let { data } = await api.postWithToken<UploadResponse>('csrf', form);
	const warning = data.upload;
	if (expectedSha && warning?.result === 'Warning' && warning.filekey && Object.keys(warning.warnings ?? {}).length === 1 && warning.warnings?.exists === image.filename) {
		const title = `File:${image.filename}`;
		const page = (await readFiles(api, [title])).get(title)!;
		const current = page.imageinfo?.[0];
		if (page.redirect || current?.sha1 !== expectedSha) {
			throw new Error('目标文件已被修改，不确认覆盖');
		}
		({ data } = await api.postWithToken<UploadResponse>('csrf', { ...fields, filekey: warning.filekey, ignorewarnings: true }));
	}
	if (data.upload?.result !== 'Success') {
		throw new Error(`Upload returned ${data.upload?.result ?? 'no result'}: ${JSON.stringify(data.upload?.warnings ?? {})}`);
	}
}

/** Start each category preparation once, sharing in-flight requests between image workers. */
export async function prepareImageCategories(api: MediaWikiApi, categories: string[], pages: ReadonlyMap<string, CategoryPage>, ready: Map<string, Promise<boolean>>): Promise<boolean> {
	const categoryNames = categories.map((category) => `Category:${category}`);
	for (const category of categories) {
		const name = `Category:${category}`;
		if (!ready.has(name)) {
			const parent = [MOTIVE_CATEGORY, LOCATION_CATEGORY, SYMBOL_CATEGORY].includes(category) ? GAME_CATEGORY : ROLE_CATEGORY;
			ready.set(name, prepareCategory(api, pages.get(name)!, parent));
		}
	}
	return (await Promise.all(categoryNames.map((name) => ready.get(name)!))).every(Boolean);
}

/** Moderated uploads have no visible file revision yet; other uploads must be confirmed. */
export async function uploadAndConfirmImage(api: MediaWikiApi, image: CharacterImage, content: Buffer, { sha1, botName, expectedSha }: { sha1: string; botName: string; expectedSha?: string }): Promise<void> {
	const title = `File:${image.filename}`;
	try {
		await uploadImage(api, image, content, expectedSha);
	} catch (error) {
		if (!isUploadQueued(error)) {
			throw error;
		}
		console.log(`已提交审核：${title}`);
		return;
	}
	const confirmed = (await readFiles(api, [title])).get(title)?.imageinfo?.[0];
	if (confirmed?.sha1 !== sha1 || confirmed.user !== botName) {
		throw new Error('未能确认上传结果，下次运行重新检查');
	}
}
