import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { formatCST } from '#lib/runtime/date.ts';
import readData from '#lib/runtime/readData.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { discoverVtuberReportPages } from './lib/report-candidates.ts';

Parser.config = 'moegirl';

interface VtuberApiPage {
	pageid?: number;
	title: string;
	revisions?: Array<{ timestamp: string; content?: string; size: number }>;
	categories?: Array<{ title: string }>;
}

interface ParsedVtuberPage {
	title: string;
	timestamp?: string;
	size?: number;
	reason?: string;
	categories: Set<string>;
}

function parseVtuberReason(title: string, content: string): string {
	const wikitext = Parser.parse(content.replaceAll('\n', ''));
	const name = wikitext.querySelectorAll('template')
		.map(({ name: tplName }) => /(?:急需改[进進]|TOP)$/i.test(tplName.trim()) && tplName).filter(Boolean)?.[0];
	if (!name) {
		console.log(`No top template: ${title}`);
		return '';
	}
	const value = wikitext.querySelector<TranscludeToken>(`template#${name}`)?.getValue() as Record<string, string | undefined> | undefined;
	return value
		? Object.keys(value)
			.filter((key) => !Number.isNaN(Number(key)) && value[key]?.trim())
			.map((key) => value[key]?.trim())
			.join(' • ')
		: '';
}

export function mergeVtuberPage(batchMap: Map<string | number, ParsedVtuberPage>, page: VtuberApiPage, overrideSet: ReadonlySet<string>): void {
	const key = page.pageid ?? page.title;
	let entry = batchMap.get(key);
	if (!entry) {
		entry = { title: page.title, categories: new Set<string>() };
		batchMap.set(key, entry);
	}
	if (entry.timestamp === undefined && page.revisions?.[0]) {
		const { timestamp, content = '', size } = page.revisions[0];
		entry.timestamp = timestamp;
		entry.size = size;
		entry.reason = parseVtuberReason(page.title, content);
	}
	for (const { title: catTitle } of page.categories || []) {
		if (!overrideSet.has(catTitle)) {
			entry.categories.add(catTitle);
		}
	}
}

async function collectVtuberBatch(api: MediaWikiApi, pageids: string, overrideSet: ReadonlySet<string>): Promise<Map<string | number, ParsedVtuberPage>> {
	const batchMap = new Map<string | number, ParsedVtuberPage>();
	for await (const data of paginateReadableRevisions<{ query?: { pages?: Record<string, VtuberApiPage> } }>(api, {
		prop: 'revisions|categories',
		pageids,
		rvprop: 'content|timestamp|size',
		rvsection: '0',
		clshow: '!hidden',
		cllimit: 'max',
	})) {
		for (const page of Object.values(data?.query?.pages || {})) {
			mergeVtuberPage(batchMap, page, overrideSet);
		}
	}

	return batchMap;
}

const main = () => runTask('Report/needImproveVtuber', async () => {
	const api = await createAndLogin('zh', 'abot');

	const overrideSet = await (async () => {
		const data = JSON.parse(await readData('moegirl/overrideCategory.json'));
		return new Set<string>([...data.page, ...data.temp, ...data.cat, ...data.vtuber]);
	})();

	const idslist = splitAndJoin(await discoverVtuberReportPages(api), 500);

	let text = '* 本页面为[[U:星海-interfacebot|机器人]]生成的填写了改进方向的[[虚拟UP主]]条目。\n* 生成时间：{{subst:#time:Y年n月j日 (D) H:i (T)}}｜{{subst:#time:Y年n月j日 (D) H:i (T)|||1}}\n\n{| class="wikitable sortable" width=100%\n|-\n! 序号 || 条目名 || 改进方向 || style="width:30%"|部分所属分类 || style="min-width:50px"|代码长度 || style="min-width:80px"|最后版本\n';
	let count = 1;

	for (const pageids of idslist) {
		const batchMap = await collectVtuberBatch(api, pageids, overrideSet);

		for (const entry of batchMap.values()) {
			if (!entry.reason || entry.timestamp === undefined || entry.size === undefined) {
				continue;
			}
			const category = [...entry.categories].map((catTitle) => `[[:${catTitle}]]`).join('，');
			const time = formatCST(entry.timestamp);
			text += `|-\n| ${count} || [[${entry.title}]] || ${entry.reason} || ${category} || ${entry.size} || ${time}\n`;
			count++;
		}
	}
	text += '|}\n\n[[Category:萌娘百科数据报告]]';

	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		pageid: '558472',
		text,
		summary: '更新数据报告',
		bot: true,
		notminor: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		required: true,
		retry: 50,
	});

});

if (import.meta.main) {
	await main();
}
