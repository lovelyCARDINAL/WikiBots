import type { Buffer } from 'node:buffer';
import type { MediaWikiApi } from 'wiki-saikou';
import { prepareImageCategories, readFiles, uploadAndConfirmImage, type CategoryPage } from './silver-palace-commons.ts';
import { decideImage, fileSha, type CharacterImage, type Checkpoint, type WikiFile } from './silver-palace-images.ts';

interface SyncContext {
	api: MediaWikiApi;
	botName: string;
	categories: ReadonlyMap<string, CategoryPage>;
	categoryReady: Map<string, Promise<boolean>>;
	readImage: (image: CharacterImage) => Promise<Buffer>;
}

type SyncResult =
	| { decision: 'new' | 'update'; checkpoint: Checkpoint }
	| { decision: 'unchanged'; checkpoint?: Checkpoint }
	| { decision: 'conflict'; reason: string };

/** Plan, recheck, then update one destination. The task owns logging, counters and checkpoint persistence. */
export async function syncImage({ api, botName, categories, categoryReady, readImage }: SyncContext, image: CharacterImage, page: WikiFile, last?: Checkpoint): Promise<SyncResult> {
	const title = `File:${image.filename}`;
	let decision = decideImage(image, page, last);
	let bytes: Buffer | undefined;
	if (decision === 'inspect') {
		bytes = await readImage(image);
		decision = decideImage(image, page, last, fileSha(bytes));
	}
	if (decision === 'unchanged') {
		return { decision, checkpoint: last?.blob !== image.sha ? { blob: image.sha, sha1: page.imageinfo![0]!.sha1! } : undefined };
	}
	if (decision === 'conflict') {
		return { decision, reason: '目标为非文件页、重定向或无法确认文件状态，保留原样。' };
	}
	if (decision !== 'new' && decision !== 'update') {
		throw new Error('Invalid upload decision');
	}
	const categoryNames = image.categories.map((category) => `Category:${category}`);
	const categoryTitle = categoryNames.join('、');
	if (!await prepareImageCategories(api, image.categories, categories, categoryReady)) {
		return { decision: 'conflict', reason: `分类冲突或创建失败：${categoryTitle}` };
	}
	const label = decision === 'new' ? '新增' : '更新';
	console.log(`${label}：${title} → ${categoryTitle}（${image.path}）`);
	const content = bytes ?? await readImage(image);
	const sha1 = fileSha(content);
	// Recheck the destination before writing, in case a human edited it since planning.
	const current = (await readFiles(api, [title])).get(title)!;
	const currentDecision = decideImage(image, current, last, sha1);
	if (currentDecision === 'unchanged') {
		return { decision: 'unchanged', checkpoint: { blob: image.sha, sha1: current.imageinfo![0]!.sha1! } };
	}
	if (currentDecision !== decision || decision === 'update' && current.imageinfo?.[0]?.sha1 !== page.imageinfo?.[0]?.sha1) {
		throw new Error('目标文件自预检后发生变化，跳过上传');
	}
	await uploadAndConfirmImage(api, image, content, {
		sha1,
		botName,
		expectedSha: decision === 'update' ? current.imageinfo![0]!.sha1 : undefined,
	});
	return { decision, checkpoint: { blob: image.sha, sha1 } };
}
