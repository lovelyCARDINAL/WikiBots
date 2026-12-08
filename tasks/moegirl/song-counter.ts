import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchReadableRevisionPages, getRevisionContentBatchSize } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { AstRange, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

Parser.config = 'moegirl';

function templateCount(parsed: WikiToken | AstRange): number {
	const templates = parsed.querySelectorAll<TranscludeToken>('template#Template:China_Temple_Song, template#Template:Temple_Song, template#Template:China_Legendary_Song');
	return templates.filter((template) => template.getValue('nocount') !== 'true').length;
}

function sectionCount(parsed: WikiToken, setData: Record<string, Record<string, Record<string, number>>>, root: string, sub: string): void {
	parsed.sections()
		?.slice(1) // 忽略序言
		.forEach((section) => {
			const header = (section.firstChild as { innerText?: string } | undefined)?.innerText ?? '';
			if (header in setData[root][sub]) {
				setData[root][sub][header] = templateCount(section);
			}
		});
}

await runTask('Report/songCounter', async () => {
	const api = await createAndLogin('zh', 'ibot');

	const { data: configRes } = await api.post<{
		query?: { pages?: Array<{ revisions?: Array<{ content?: string }> }> };
	}>({
		prop: 'revisions',
		titles: 'Module:VOCALOID_Song_Counter/data.json',
		rvprop: 'content',
	}, {
		retry: 15,
	});
	const setPage = configRes?.query?.pages?.[0]?.revisions?.[0]?.content;
	if (!setPage) {
		throw new Error('Missing Module:VOCALOID_Song_Counter/data.json');
	}
	const setData = JSON.parse(setPage);
	const titles = [...new Set(Object.keys(setData).flatMap((page) => {
		if (typeof setData[page] === 'number') {
			return page;
		}
		if (typeof setData[page].root === 'number' || setData[page]?.section
			|| setData[page]?.['bilibili投稿'] || setData[page]?.['YouTube投稿']) {
			return Object.keys(setData[page]).flatMap((subpage) => {
				const result = [];
				switch (subpage) {
					case 'root':
					case 'section':
						result.push(page);
						break;
					case 'bilibili投稿':
					case 'YouTube投稿':
						if (typeof setData[page][subpage] === 'number') {
							result.push(`${page}/${subpage}`);
						} else {
							result.push(...Object.keys(setData[page][subpage]).map((subsub) => `${page}/${subpage}/${subsub}`));
						}
						break;
					default:
						result.push(`${page}/${subpage}`);
						break;
				}
				return result;
			});
		}
		return Object.keys(setData[page]).map((subpage) => `${page}/${subpage}`);
	}))];

	const batchSize = await getRevisionContentBatchSize(api, titles.length);
	for (const chunk of splitAndJoin(titles, batchSize)) {
		const pages = await fetchReadableRevisionPages<{ title: string; revisions?: Array<{ content?: string }> }>(api, {
			prop: 'revisions',
			titles: chunk,
			rvprop: 'content',
		}, {
			retry: 15,
		});

		for (const { title, revisions } of pages) {
			const content = revisions?.[0]?.content;
			if (!content) {
				continue;
			}
			const [root, sub, subsub] = title.split(/\/(?!Ego)/);
			const parsed = Parser.parse(content);
			switch (sub) {
				case undefined:
					if (typeof setData[root]?.root === 'number') {
						setData[root].root = templateCount(parsed);
					} else if (setData[root]?.section) {
						sectionCount(parsed, setData, root, 'section');
					} else {
						setData[root] = templateCount(parsed);
					}
					break;
				case '梗曲相关':
					sectionCount(parsed, setData, root, sub);
					break;
				case 'YouTube投稿':
				case 'bilibili投稿':
					if (subsub) {
						setData[root][sub][subsub] = templateCount(parsed);
					} else {
						setData[root][sub] = templateCount(parsed);
					}
					break;
				default:
					setData[root][sub] = templateCount(parsed);
					break;
			}
		}
	}
	
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title: 'Module:VOCALOID_Song_Counter/data.json',
		text: JSON.stringify(setData),
		summary: '更新歌曲统计数据',
		bot: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		required: true,
		retry: 50,
	});
	
});
