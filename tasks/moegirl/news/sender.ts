import { env } from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';

const type = env.TYPE;

const getSectionTitle = () => {
	const now = new Date();
	const currentYear = now.getFullYear();
	const currentMonth = now.getMonth();
	const year = currentMonth === 0 ? currentYear - 1 : currentYear;
	const month = currentMonth === 0 ? 12 : currentMonth;

	const toChineseNumber = (num: number): string => {
		const chineseNumbers = ['〇', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
		return num
			.toString()
			.split('')
			.map((digit) => chineseNumbers[Number(digit)])
			.join('');
	};

	const toChineseMonth = (m: number): string => {
		const chineseMonths = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'];
		return chineseMonths[m - 1];
	};

	const zhYear = toChineseNumber(year);
	const zhMonth = toChineseMonth(month);

	return `《[[萌娘百科:萌娘百科月报|萌娘百科月报]]》[[萌娘百科:萌娘百科月报/${year}年${month}月|${zhYear}年${zhMonth}月号]]`;
};

async function getPagelist(api: MediaWikiApi) {
	const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await api.post<MwPageContentResponse>({
		prop: 'revisions',
		pageids: '488029',
		rvprop: 'content',
		rvsection: '1',
	}, {
		retry: 15,
	});
	const regex = /\[\[(User[ _]talk:.*?)\]\]/gi;
	const matches = [...content.matchAll(regex)];
	return matches.map((match) => match[1]);
}

await runTask('News/sender', async () => {
	const api = await createAndLogin('zh', 'bot');

	const sectiontitle = getSectionTitle();

	const sendNews = async (title: string): Promise<void> => {
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			title,
			section: 'new',
			sectiontitle,
			text: '{{subst:User:星海子/月报}}',
			tags: 'Bot',
			summary: '您有一份新的月报，请注意查收！ ',
			watchlist: 'nochange',
			bot: true,
		}, {
			retry: 50,
		});
	};

	switch (type) {
		case '0':
		default:
			console.log(sectiontitle);
			await sendNews('User talk:星海子/月报');
			break;
		case '1':
			await mapLimit(await getPagelist(api), 5, async (title) => {
				await sendNews(title);
			});
			break;
	}

});