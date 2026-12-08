import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';

const MAP = {
	'A-D': ['A', 'B', 'C', 'D'],
	'E-J': ['E', 'F', 'G', 'H', 'I', 'J'],
	'K-N': ['K', 'L', 'M', 'N'],
	'O-T': ['O', 'P', 'Q', 'R', 'S', 'T'],
	'U-Z': ['U', 'V', 'W', 'X', 'Y', 'Z'],
	'0-1': ['0', '1'],
	'2-4': ['2', '3', '4'],
	'5-7': ['5', '6', '7'],
	'8-9': ['8', '9', '!', '?', '.', '&', '$', '@', '~', '(', ')', '%', "'", '"', '=', '-', '+', '。', '，', '？', '—', '“', '”', '…', '☆', '▽', '`', '^'],
};

async function queryFiles(cmapi: MediaWikiApi, apprefix: string): Promise<Array<[string, number]>> {
	const result: Array<[string, number]> = [];
	for await (const data of paginate<{ query?: { allpages?: Array<{ title: string; pageid: number }> } }>(cmapi, {
		list: 'allpages',
		apprefix,
		apnamespace: '6',
		apfilterredir: 'nonredirects',
		aplimit: 'max',
	})) {
		if (data.query?.allpages) {
			result.push(...data.query.allpages.map((page): [string, number] => [page.title, page.pageid]));
		}
	}
	return result;
}

function isBadTitle(fulltitle: string): boolean {
	const title = fulltitle.replace(/^File:(.+?)\.(?:ogg|ogv|oga|flac|opus|wav|webm|mp3|png|gif|jpg|jpeg|webp|svg|pdf|jp2|ttf|woff2|mp4)$/i, '$1');
	const isDoubleExtension = /\.\w{3,4}$/.test(title);
	const isSymbolStart = /^\W/.test(title);
	if (isDoubleExtension || isSymbolStart) {
		return true;
	}
	const name = title.replaceAll(/[^\w. ]/g, '');
	return name.length > 15 && /^[\w.]+$/.test(name) && /\d/.test(name);
}

async function updateData(zhapi: MediaWikiApi, title: string, text: string): Promise<void> {
	await safePostWithToken(zhapi, 'csrf', {
		action: 'edit',
		title,
		text,
		summary: '更新数据报告',
		bot: true,
		notminor: true,
		nocreate: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		required: true,
		retry: 50,
	});
}

await runTask('Report/badFileName', async () => {
	const [zhapi, cmapi] = await Promise.all([
		createAndLogin('zh', 'abot'),
		createAndLogin('cm', 'abot'),
	]);

	const excludeRegex = await (async () => {
		const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await zhapi.post<MwPageContentResponse>({
			prop: 'revisions',
			titles: 'User:星海子/BotConfig/excludeFilePrefix.json',
			rvprop: 'content',
		}, {
			retry: 15,
		});
		const exclude = (JSON.parse(content) as string[]).flat(Infinity).join('|');
		return new RegExp(`^File:(?!${exclude}).+?$`);
	})();

	await mapLimit(Object.entries(MAP), 5, async ([key, value]) => {
		const pagelist = await mapLimit(value, 5, async (char) => {
			return await queryFiles(cmapi, char);
		}).then((result) => result.flat().filter((item) => excludeRegex.test(item[0]) && isBadTitle(item[0])));

		let text = '* 本页面为[[U:星海-interfacebot|机器人]]生成的疑似命名不当的文件名，以供维护人员检查。\n* 生成时间：{{subst:#time:Y年n月j日 (D) H:i (T)}}｜{{subst:#time:Y年n月j日 (D) H:i (T)|||1}}\n\n{| class="wikitable sortable center plainlinks" style="word-break:break-all"\n|-\n! width=17%|页面ID !! 文件名 !! width=23%|操作\n';
		for (const [title, pageid] of pagelist) {
			text += `|-\n| ${pageid} || [[:${title}]] || [{{canonicalurl:cm:${title}}} 查看]｜[[Special:链入页面/${title}|链入]]\n`;
		}
		text += '|}\n\n[[Category:萌娘百科数据报告]]';

		await updateData(zhapi, `萌娘百科:疑似不当文件名数据/${key}`, text);
	});

});