import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { getRepoFileSha, putRepoFile } from '#lib/api/githubContents.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';

interface OverrideCategoryConfig {
	cat: string[];
	vtuber_cat: string[];
	[key: string]: unknown;
}

interface CategoryMember {
	title: string;
}

interface RevisionPage {
	revisions?: Array<{ content?: string }>;
}

async function fetchSubcategories(api: MediaWikiApi, cat: string): Promise<string[]> {
	const { data } = await api.post<{ query?: { categorymembers?: CategoryMember[] } }>({
		list: 'categorymembers',
		cmtitle: cat,
		cmprop: 'title',
		cmtype: 'subcat',
		cmlimit: 'max',
	}, {
		retry: 50,
	});
	return (data.query?.categorymembers ?? []).map(({ title }) => title);
}

await runTask('Internal/updateOverrideCategory', async () => {
	if (!config.moegirl.sites.zh.ibot.password) {
		throw new Error('ZH_IBOT is not set');
	}

	const api = await createAndLogin('zh', 'ibot');

	const { data: revData } = await api.post<{ query?: { pages?: RevisionPage[] } }>({
		prop: 'revisions',
		titles: 'User:星海子/BotData/overrideCategory.json',
		rvprop: 'content',
	}, {
		retry: 15,
	});
	const content = revData.query?.pages?.[0]?.revisions?.[0]?.content;
	const setData = JSON.parse(content || '{}') as OverrideCategoryConfig;

	const data: Record<string, unknown> = {};
	for (const key of Object.keys(setData)) {
		if (!key.endsWith('cat') && !key.startsWith('_')) {
			data[key] = setData[key];
		}
	}

	const [catList, vtuberCatList] = await Promise.all([
		mapLimit(setData.cat ?? [], 5, (cat) => fetchSubcategories(api, cat)),
		mapLimit(setData.vtuber_cat ?? [], 5, (cat) => fetchSubcategories(api, cat)),
	]);
	data.cat = catList.flat();
	data.vtuber = vtuberCatList.flat().concat(Array.isArray(data.vtuber) ? data.vtuber.filter((item): item is string => typeof item === 'string') : []);

	try {
		const sha = await getRepoFileSha('data/overrideCategory.json', {
			owner: 'lovelyCARDINAL',
			repo: 'WikiBots',
		});
		await putRepoFile('data/overrideCategory.json', {
			owner: 'lovelyCARDINAL',
			repo: 'WikiBots',
			message: 'auto: update override category data',
			content: JSON.stringify(data, null, '\t'),
			sha,
		});
		console.log('SUCCESS!');
	} catch (error) {
		console.error('ERROR:', error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
});
