import { isDeepStrictEqual } from 'node:util';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import paginate from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';

const configTitle = 'User:星海子/BotData/overrideCategory.json';
const outputPath = 'data/moegirl/overrideCategory.json';
const repository = { owner: 'lovelyCARDINAL', repo: 'WikiBots' };
const outputLists = ['page', 'temp', 'cat', 'vtuber'];

interface RevisionPage {
	missing?: boolean;
	invalid?: boolean;
	revisions?: Array<{ slots?: { main?: { content?: unknown } } }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string' && item.trim().length > 0);
}

function requireList(value: unknown, name: string): string[] {
	if (!isStringList(value)) {
		throw new Error(`分类过滤配置的 ${name} 必须是非空字符串组成的数组（可明确填写 []）`);
	}
	return value;
}

const uniqueSorted = (items: string[]) => [...new Set(items)].sort();

async function fetchSubcategories(api: MediaWikiApi, cat: string): Promise<string[]> {
	const titles: string[] = [];
	for await (const data of paginate<{ query?: { categorymembers?: unknown } }>(api, {
		list: 'categorymembers',
		cmtitle: cat,
		cmprop: 'title',
		cmtype: 'subcat',
		cmlimit: 'max',
	}, { retry: 50 })) {
		const members = data.query?.categorymembers;
		if (!Array.isArray(members) || data.warnings) {
			throw new Error(`未能完整读取 ${cat} 的直属子分类`);
		}
		for (const member of members as unknown[]) {
			const title = isRecord(member) ? member.title : undefined;
			if (typeof title !== 'string' || !title.trim()) {
				throw new Error(`${cat} 返回了无效的子分类标题`);
			}
			titles.push(title);
		}
	}
	return titles;
}

function matchesPrevious(content: string, next: Record<string, unknown>): boolean {
	let previous: unknown;
	try {
		previous = JSON.parse(content);
	} catch {
		return false;
	}
	if (!isRecord(previous)) {
		return false;
	}
	for (const key of outputLists) {
		const list = previous[key];
		if (!isStringList(list)) {
			return false;
		}
		previous[key] = uniqueSorted(list);
	}
	return isDeepStrictEqual(previous, next);
}

export async function updateOverrideCategory(
	api: MediaWikiApi,
	{ read = getRepoFile, write = putRepoFile } = {},
): Promise<boolean> {
	// Capture the output SHA before reading any wiki data. A concurrent write must
	// invalidate this run instead of letting an older scan overwrite newer output.
	const previous = await read(outputPath, repository);
	const { data: revData } = await api.post<{ query?: { pages?: RevisionPage[] } }>({
		prop: 'revisions',
		titles: configTitle,
		rvprop: 'content',
		rvslots: 'main',
		formatversion: 2,
	}, { retry: 15 });
	const page = revData.query?.pages?.[0];
	const content = page?.revisions?.[0]?.slots?.main?.content;
	if (!page || page.missing || page.invalid || typeof content !== 'string' || !content.trim() || revData.warnings) {
		throw new Error(`无法读取分类过滤配置：${configTitle}`);
	}
	const setData: unknown = JSON.parse(content);
	if (!isRecord(setData)) {
		throw new Error('分类过滤配置必须是 JSON 对象');
	}

	const pageList = requireList(setData.page, 'page');
	const tempList = requireList(setData.temp, 'temp');
	const parents = requireList(setData.cat, 'cat');
	const vtuberParents = requireList(setData.vtuber_cat, 'vtuber_cat');
	const vtuber = setData.vtuber === undefined ? [] : requireList(setData.vtuber, 'vtuber');

	const allParents = [...new Set([...parents, ...vtuberParents])];
	const childLists = await mapLimit(allParents, 5, (parent) => fetchSubcategories(api, parent));
	const children = new Map(allParents.map((parent, index) => [parent, childLists[index]]));
	const expand = (list: string[]) => list.flatMap((parent) => children.get(parent)!);

	const data = {
		...Object.fromEntries(Object.entries(setData).filter(([key]) => !key.endsWith('cat') && !key.startsWith('_'))),
		page: uniqueSorted(pageList),
		temp: uniqueSorted(tempList),
		cat: uniqueSorted(expand(parents)),
		vtuber: uniqueSorted([...expand(vtuberParents), ...vtuber]),
	};
	if (matchesPrevious(previous.content, data)) {
		return false;
	}
	await write(outputPath, {
		...repository,
		message: 'auto: update override category data',
		content: JSON.stringify(data, null, '\t'),
		sha: previous.sha,
	});
	return true;
}

if (import.meta.main) {
	await runTask('Internal/updateOverrideCategory', async () => {
		const api = await createAndLogin('zh', 'abot');
		console.log(await updateOverrideCategory(api) ? 'SUCCESS!' : '分类过滤名单未变化，跳过提交。');
	});
}
