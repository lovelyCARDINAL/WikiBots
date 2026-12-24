import { Buffer } from 'node:buffer';
import { appendFile } from 'node:fs/promises';
import process from 'node:process';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import { queryWithRetry, safePostWithToken } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { markTaskIncomplete, recordPageChange, recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import {
	collectImages,
	decideImage,
	fileDescription,
	fileSha,
	isUploadQueued,
	GAME_CATEGORY,
	LOCATION_CATEGORY,
	MOTIVE_CATEGORY,
	SYMBOL_CATEGORY,
	ROLE_CATEGORY,
	SOURCE_REPOSITORY,
	parseState,
	validateImageBytes,
	type CharacterImage,
	type SourceBlob,
	type WikiFile,
} from './lib/silver-palace-images.ts';

const STATE_PATH = 'moegirl/silver-palace-images.json';
const STATE_REPO = { branch: 'time' };
const GITHUB_API = `https://api.github.com/repos/${SOURCE_REPOSITORY}`;
const REPO_OPTIONS = { owner: 'mc-ctrl', repo: 'SilverPalaceWiki' };
const HEADERS = {
	Accept: 'application/vnd.github+json',
	'User-Agent': 'lovelyCARDINAL/WikiBots',
	'X-GitHub-Api-Version': '2022-11-28',
	...config.ghaccess && { Authorization: `Bearer ${config.ghaccess}` },
};

const githubJson = <T>(path: string, decode: (data: unknown) => T): Promise<T> => fetchJson(`${GITHUB_API}/${path}`, 4, `SilverPalaceWiki ${path}`, decode, HEADERS);

function sha(value: unknown): string {
	if (typeof value !== 'string' || !/^[0-9a-f]{40}$/u.test(value)) {
		throw new Error('Invalid upstream Git SHA');
	}
	return value;
}

async function readSource() {
	const head = await githubJson('commits/main', (data) => {
		const result = data as { sha?: unknown; commit?: { tree?: { sha?: unknown } } };
		return { commit: sha(result.sha), tree: sha(result.commit?.tree?.sha) };
	});
	const blobs = await githubJson(`git/trees/${head.tree}?recursive=1`, (data) => {
		const result = data as { truncated?: boolean; tree?: Array<SourceBlob & { type: string }> };
		if (result.truncated !== false || !Array.isArray(result.tree)) {
			throw new Error('Incomplete upstream Git tree');
		}
		return new Map(result.tree.filter((entry) => entry.type === 'blob').map((entry) => [entry.path, entry]));
	});
	const readData = async (path: string): Promise<unknown> => {
		const file = await getRepoFile(path, { ...REPO_OPTIONS, branch: head.commit });
		if (file.sha !== blobs.get(path)?.sha) {
			throw new Error(`Upstream data does not match the pinned Git tree: ${path}`);
		}
		return JSON.parse(file.content);
	};
	const [characters, motives] = await Promise.all([readData('WikiOutput/characters.json'), readData('WikiOutput/motives.json')]);
	return { commit: head.commit, images: collectImages(characters, motives, blobs) };
}

async function readImage(image: CharacterImage): Promise<Buffer> {
	const bytes = await githubJson(`git/blobs/${image.sha}`, (data) => {
		const result = data as { sha?: string; encoding?: string; content?: string };
		if (result.sha !== image.sha || result.encoding !== 'base64' || typeof result.content !== 'string') {
			throw new Error(`Invalid blob response for ${image.path}`);
		}
		return Buffer.from(result.content, 'base64');
	});
	validateImageBytes(bytes, image);
	return bytes;
}

interface CategoryPage {
	title: string;
	missing?: boolean;
	redirect?: boolean;
	categories?: Array<{ title: string }>;
	categoryinfo?: { size: number };
}

async function readPages<T extends { title: string }>(api: MediaWikiApi, titles: string[], params: MwApiParams): Promise<Map<string, T>> {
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

const readFiles = (api: MediaWikiApi, titles: string[]): Promise<Map<string, WikiFile>> => readPages(api, titles, {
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
async function uploadImage(api: MediaWikiApi, image: CharacterImage, bytes: Buffer, expectedSha?: string): Promise<void> {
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

const counts = { 'new': 0, update: 0, unchanged: 0, conflict: 0, failed: 0 };
const uploaded: string[] = [];
let sourceCommit: string | undefined;

await runTask('File/silverPalaceImages', async () => {
	const args = process.argv.slice(2);
	if (args.length) {
		throw new Error('Usage: npm run bot -- silver-palace-images');
	}
	if (!config.ghaccess) {
		throw new Error('上传模式需要可写入仓库断点的 GITHUB_TOKEN 或 GH_TOKEN；未执行站点写入');
	}
	const { commit, images } = await readSource();
	sourceCommit = commit;
	const types = Object.groupBy(images, ({ filename }) => filename.startsWith('SilverPalace-Identity-') ? '身份' : filename.startsWith('SilverPalace-Element-') ? '战斗属性' : filename.startsWith('SilverPalace-Motive-') ? '动机' : filename.startsWith('SilverPalace-Location-') ? '地点' : filename.includes('-Memoir-') ? '纪念' : /-Persona(?:-\d+)?\.webp$/u.test(filename) ? '本性' : '角色美术');
	console.log(`上游版本 ${commit}：${images.length} 个图片候选（上传）`);
	console.log(Object.entries(types).map(([name, entries]) => `${name} ${entries?.length ?? 0}`).join('，'));
	const api = await createAndLogin('cm', 'abot');
	const { data } = await queryWithRetry<{ query?: { userinfo?: { name: string; rights?: string[] } } }>(api, {
		action: 'query',
		meta: 'userinfo',
		uiprop: 'rights',
	}, { label: '共享站 adminbot 权限' });
	const bot = data.query?.userinfo;
	if (!bot?.name || !bot.rights?.includes('upload') || !bot.rights.includes('reupload') || !bot.rights.includes('bot')) {
		throw new Error('共享站 adminbot 未登录或没有所需上传/机器人权限');
	}
	const checkpoint = await getRepoFile(STATE_PATH, STATE_REPO).catch((error: unknown) => {
		if (getHttpStatus(error) !== 404) {
			throw error;
		}
		return { content: '{}', sha: undefined };
	});
	const state = parseState(checkpoint.content);
	const initialState = JSON.stringify(state);
	const titles = images.map((image) => `File:${image.filename}`);
	const files = await readFiles(api, titles);
	const categoryTitles = [...new Set([...images.flatMap((image) => image.categories.map((category) => `Category:${category}`)), `Category:${ROLE_CATEGORY}`, `Category:${GAME_CATEGORY}`])];
	const categories = await readPages<CategoryPage>(api, categoryTitles, {
		prop: 'info|categoryinfo|categories',
		cllimit: 500,
		clcategories: [`Category:${ROLE_CATEGORY}`, `Category:${GAME_CATEGORY}`],
	});
	const categoryReady = new Map<string, Promise<boolean>>();
	for (const name of [ROLE_CATEGORY, GAME_CATEGORY]) {
		const parent = categories.get(`Category:${name}`)!;
		if (parent.redirect || parent.missing) {
			throw new Error(`共享站总分类不存在或已重定向：${parent.title}`);
		}
	}
	const updates = await mapLimit(images, 3, async (image) => {
		const title = `File:${image.filename}`;
		const page = files.get(title)!;
		const last = state[image.filename];
		try {
			let decision = decideImage(image, page, last);
			let bytes: Buffer | undefined;
			if (decision === 'inspect') {
				bytes = await readImage(image);
				decision = decideImage(image, page, last, fileSha(bytes));
			}
			if (decision === 'unchanged') {
				counts.unchanged++;
				return last?.blob !== image.sha ? { blob: image.sha, sha1: page.imageinfo![0]!.sha1! } : undefined;
			}
			if (decision === 'conflict') {
				counts.conflict++;
				markTaskIncomplete(title, '目标为非文件页、重定向或无法确认文件状态，保留原样。');
				return;
			}
			if (decision !== 'new' && decision !== 'update') {
				throw new Error('Invalid upload decision');
			}
			const categoryNames = image.categories.map((category) => `Category:${category}`);
			const categoryTitle = categoryNames.join('、');
			for (const category of image.categories) {
				const name = `Category:${category}`;
				if (!categoryReady.has(name)) {
					const parent = [MOTIVE_CATEGORY, LOCATION_CATEGORY, SYMBOL_CATEGORY].includes(category) ? GAME_CATEGORY : ROLE_CATEGORY;
					categoryReady.set(name, prepareCategory(api, categories.get(name)!, parent));
				}
			}
			if (!(await Promise.all(categoryNames.map((name) => categoryReady.get(name)!))).every(Boolean)) {
				counts.conflict++;
				markTaskIncomplete(title, `分类冲突或创建失败：${categoryTitle}`);
				return;
			}
			const label = decision === 'new' ? '新增' : '更新';
			console.log(`${label}：${title} → ${categoryTitle}（${image.path}）`);
			const content = bytes ?? await readImage(image);
			const sha1 = fileSha(content);
			// Recheck the destination before writing, in case a human edited it since planning.
			const current = (await readFiles(api, [title])).get(title)!;
			const currentDecision = decideImage(image, current, last, sha1);
			if (currentDecision === 'unchanged') {
				counts.unchanged++;
				return { blob: image.sha, sha1: current.imageinfo![0]!.sha1! };
			}
			if (currentDecision !== decision || decision === 'update' && current.imageinfo?.[0]?.sha1 !== page.imageinfo?.[0]?.sha1) {
				throw new Error('目标文件自预检后发生变化，跳过上传');
			}
			let queued = false;
			try {
				await uploadImage(api, image, content, decision === 'update' ? current.imageinfo![0]!.sha1 : undefined);
			} catch (error) {
				if (!isUploadQueued(error)) {
					throw error;
				}
				queued = true;
				console.log(`已提交审核：${title}`);
			}
			if (!queued) {
				const confirmed = (await readFiles(api, [title])).get(title)?.imageinfo?.[0];
				if (confirmed?.sha1 !== sha1 || confirmed.user !== bot.name) {
					throw new Error('未能确认上传结果，下次运行重新检查');
				}
			}
			counts[decision]++;
			uploaded.push(`- \`${title}\`${decision === 'update' ? '（覆盖）' : ''}`);
			return { blob: image.sha, sha1 };
		} catch (error) {
			counts.failed++;
			const reason = error instanceof Error ? error.message : String(error);
			recordWriteFailure(title, reason);
			console.error(`${title}: ${reason}`);
			process.exitCode = 1;
		}
	});
	for (const [index, entry] of updates.entries()) {
		if (entry) {
			state[images[index]!.filename] = entry;
		}
	}
	if (JSON.stringify(state) !== initialState) {
		await putRepoFile(STATE_PATH, { ...STATE_REPO, sha: checkpoint.sha, content: `${JSON.stringify(state, null, 2)}\n`, message: 'auto: update Silver Palace image checkpoint' });
	}
}, { pageChanges: { title: '白银之城图片同步', siteUrls: { cm: 'https://commons.moegirl.org.cn' } } });

const total = counts.new + counts.update;
const result = `已上传 ${total} 张（新增 ${counts.new}、覆盖 ${counts.update}），未变更 ${counts.unchanged}，冲突 ${counts.conflict}，失败 ${counts.failed}`;
console.log(result);
const markdown = `${[
	'\n### 成功上传的文件',
	...sourceCommit ? [`上游提交：\`${sourceCommit}\``] : [],
	result,
	uploaded.length ? uploaded.sort().join('\n') : '无。',
].join('\n\n') }\n`;
for (const path of new Set([process.env.GITHUB_STEP_SUMMARY, process.env.ACTIONS_REPORT])) {
	if (path) {
		await appendFile(path, markdown);
	}
}
