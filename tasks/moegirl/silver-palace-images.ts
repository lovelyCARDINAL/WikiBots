import { Buffer } from 'node:buffer';
import { appendFile } from 'node:fs/promises';
import process from 'node:process';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import { queryWithRetry } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { markTaskIncomplete, recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import { readFiles, readPages, type CategoryPage } from './lib/silver-palace-commons.ts';
import {
	collectImages,
	GAME_CATEGORY,
	ROLE_CATEGORY,
	SOURCE_REPOSITORY,
	parseState,
	validateImageBytes,
	type CharacterImage,
	type SourceBlob,
} from './lib/silver-palace-images.ts';
import { syncImage } from './lib/silver-palace-sync.ts';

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
	const syncContext = { api, botName: bot.name, categories, categoryReady, readImage };
	const updates = await mapLimit(images, 3, async (image) => {
		const title = `File:${image.filename}`;
		try {
			const result = await syncImage(syncContext, image, files.get(title)!, state[image.filename]);
			counts[result.decision]++;
			if (result.decision === 'conflict') {
				markTaskIncomplete(title, result.reason);
				return;
			}
			if (result.decision === 'new' || result.decision === 'update') {
				uploaded.push(`- \`${title}\`${result.decision === 'update' ? '（覆盖）' : ''}`);
			}
			return result.checkpoint;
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
