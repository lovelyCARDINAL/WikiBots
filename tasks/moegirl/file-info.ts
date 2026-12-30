import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { getTimeData, editTimeData } from '#lib/runtime/lastTime.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { wikiLogError } from '#lib/runtime/wikiLogPolicy.ts';
import { warnWriteDependency } from '#lib/runtime/wikiWriteSummary.ts';
import type { MwPageContentResponse } from '#lib/types/mediawiki.d.ts';
import { deniesBotEdit } from '#lib/wiki/bots.ts';

async function pageEdit(zhapi: MediaWikiApi, title: string, text: string, summary: string, sectiontitle: string): Promise<boolean> {
	const response = await safePostWithToken(zhapi, 'csrf', {
		action: 'edit',
		title,
		sectiontitle,
		section: 'new',
		text,
		tags: 'Bot',
		summary,
		watchlist: 'nochange',
		bot: true,
	}, {
		retry: 50,
	});
	return Boolean(response);
}

interface FileInfoPage {
	title: string;
	revisions?: Array<{ parentid: number; content?: string; user?: string }>;
	categories?: Array<{ title: string }>;
}

interface FileCheckContext {
	zhapi: MediaWikiApi;
	cmapi: MediaWikiApi;
	badCatSet: Set<string>;
	prefixRegex: RegExp;
	noCatSet: Set<string>;
	noBotsUser: Set<string>;
	badCatUser: Set<string>;
	titleUser: Set<string>;
	linkUser: Set<string>;
	noCatUser: Set<string>;
}

const TITLE_REGEX = /^File:(.+?)\..{3,4}$/;
const NAME_REGEX = /^[a-z0-9.\-@+]+$/i;
const NUMBER_REGEX = /\d\D+\d.*\d|\d.*\d\D+\d/;
const LINK_REGEX = /源地址[:：](.*?)\n/;

function badTitleCheck(title: string): boolean {
	if (title.includes(' ')) {
		return false;
	}
	const match = TITLE_REGEX.exec(title);
	if (!match) {
		return false;
	}
	const name = match[1];
	return name.length > 15 && NAME_REGEX.test(name) && NUMBER_REGEX.test(name);
}

function badLinkCheck(str: string): string | false {
	if (!str.includes('源地址')) {
		return false;
	}
	const match = LINK_REGEX.exec(str);
	const sourceAddress = match?.[1]?.trim();
	return sourceAddress && !sourceAddress.toLowerCase().startsWith('http') ? sourceAddress : false;
}

export async function notifyAndLog(
	zhapi: MediaWikiApi,
	user: string,
	hasNoBots: boolean,
	message: string,
	logColumns: string,
): Promise<string> {
	let status = ' {{tlx|bots}}';
	if (!hasNoBots) {
		const sent = await pageEdit(zhapi, `User talk:${user}`, message, '关于您近期上传的文件～', '关于您近期上传的文件');
		status = sent ? '' : ' 未通知';
	}
	return `\n|-\n|{{user|${user}}} || ${logColumns} ||${status}`;
}

async function confirmNoCategory(cmapi: MediaWikiApi, title: string, noCatSet: Set<string>): Promise<boolean> {
	// Temporary workaround for stale categorylinks on Commons (observed after batch uploads).
	// Remove once query+categories reliably reflects parser output again.
	try {
		const { data } = await cmapi.post<{ parse?: { categories?: Array<{ category: string }> } }>({
			action: 'parse',
			page: title,
			prop: 'categories',
			formatversion: 2,
		});
		const categories = data.parse?.categories;
		if (!Array.isArray(categories) || categories.some((item) => typeof item?.category !== 'string' || !item.category)) {
			throw new Error('Invalid parse.categories response');
		}
		return categories.every(({ category }) => noCatSet.has(`Category:${category.replaceAll('_', ' ')}`));
	} catch (error) {
		// A failed verification is not evidence that the file lacks categories.
		warnWriteDependency(`FileInfo (${title}) 无实质分类提醒`, wikiLogError(error));
		return false;
	}
}

export async function processFilePage(page: FileInfoPage, ctx: FileCheckContext): Promise<string> {
	const { title, revisions, categories } = page;
	const user = revisions?.[0]?.user;
	if (!user || revisions?.[0]?.parentid !== 0) {
		return '';
	}
	const content = revisions[0].content ?? '';
	const hasNoBots = ctx.noBotsUser.has(user);
	let log = '';

	if (!ctx.titleUser.has(user) && !ctx.prefixRegex.test(title) && badTitleCheck(title)) {
		ctx.titleUser.add(user);
		log += await notifyAndLog(
			ctx.zhapi,
			user,
			hasNoBots,
			`{{subst:User:星海子/BotMessages/FileName|filename=${title}}}`,
			`[[cm:${title}|${title}]] || 文件名 ||`,
		);
	}

	const foundLink = !ctx.linkUser.has(user) ? badLinkCheck(content) : false;
	if (foundLink) {
		ctx.linkUser.add(user);
		log += await notifyAndLog(
			ctx.zhapi,
			user,
			hasNoBots,
			`{{subst:User:星海子/BotMessages/FileLink|filename=${title}|link=<code><nowiki>${foundLink}</nowiki></code>}}`,
			`[[cm:${title}|${title}]] || 源地址 || <code><nowiki>${foundLink}</nowiki></code>`,
		);
	}

	const categoryData = categories?.map((item) => item.title) || [];
	if (!ctx.noCatUser.has(user) && categoryData.every((cat) => ctx.noCatSet.has(cat))
		&& await confirmNoCategory(ctx.cmapi, title, ctx.noCatSet) && !ctx.noCatUser.has(user)) {
		ctx.noCatUser.add(user);
		log += await notifyAndLog(
			ctx.zhapi,
			user,
			hasNoBots,
			`{{subst:User:星海子/BotMessages/FileNoCat|filename=${title}}}`,
			`[[cm:${title}|${title}]] || 分类 || 无实质分类`,
		);
	}

	if (!ctx.badCatUser.has(user)) {
		const badCategories = categoryData.filter((cat) => ctx.badCatSet.has(cat));
		if (badCategories.length > 0) {
			const badCategoryLinks = badCategories.map((cat) => `[[[[:cm:${cat}|${cat}]]]]`).join('、');
			ctx.badCatUser.add(user);
			log += await notifyAndLog(
				ctx.zhapi,
				user,
				hasNoBots,
				`{{subst:User:星海子/BotMessages/FileCat|filename=${title}|category=${badCategoryLinks}}}`,
				`[[cm:${title}|${title}]] || 分类 || ${badCategoryLinks}`,
			);
		}
	}

	return log;
}

async function loadFileInfoConfig(zhapi: MediaWikiApi) {
	const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await zhapi.post<MwPageContentResponse>({
		prop: 'revisions',
		titles: 'User:星海子/BotConfig/incorrectFileInfo.json',
		rvprop: 'content',
	}, {
		retry: 15,
	});
	const jsonContent = JSON.parse(content) as {
		badCategory: string[];
		badCategoryOverride: string[];
		titlePrefixOverride: string[];
		noCategory: string[];
	};
	return {
		badCatSet: new Set(
			jsonContent.badCategory
				.flatMap((name) => ['Category:', 'Category:作者:'].map((prefix) => `${prefix}${name}`))
				.filter((item) => !jsonContent.badCategoryOverride.includes(item.replace('Category:', ''))),
		),
		prefixRegex: jsonContent.titlePrefixOverride.length
			? new RegExp(`File:(?:${jsonContent.titlePrefixOverride.join('|')})`)
			: /$^/,
		noCatSet: new Set(jsonContent.noCategory.map((name) => `Category:${name}`)),
	};
}

async function fetchNoBotsUsers(zhapi: MediaWikiApi): Promise<Set<string>> {
	const users = new Set<string>();
	for await (const data of paginate<{
		query?: { pages?: Array<{ title: string; revisions?: Array<{ content?: string }> }> };
	}>(zhapi, {
		prop: 'revisions',
		titles: 'Template:Bots',
		generator: 'transcludedin',
		rvprop: 'content',
		gtiprop: 'title',
		gtinamespace: '3',
		gtilimit: 'max',
	})) {
		for (const { title, revisions } of data.query?.pages ?? []) {
			if (title.startsWith('User talk:') && deniesBotEdit(revisions?.[0]?.content ?? '', '机娘星海酱', 'fileInfo')) {
				users.add(title.slice('User talk:'.length));
			}
		}
	}
	return users;
}

export async function collectFileInfoPages(cmapi: MediaWikiApi, gaistart: string, gaiend: string): Promise<Map<string, FileInfoPage>> {
	const fileData = new Map<string, FileInfoPage>();
	for await (const { query } of paginateReadableRevisions<{ query?: { pages?: FileInfoPage[] } }>(cmapi, {
		prop: 'revisions|categories',
		generator: 'allimages',
		rvprop: 'user|content|timestamp|ids',
		cllimit: 'max',
		gaisort: 'timestamp',
		gaidir: 'newer',
		gaistart,
		gaiend,
		gaifilterbots: 'nobots',
		gailimit: '500',
	})) {
		for (const { title, revisions, categories } of query?.pages ?? []) {
			const existing = fileData.get(title);
			fileData.set(title, {
				title,
				revisions: revisions?.length ? revisions : existing?.revisions,
				categories: [...existing?.categories ?? [], ...categories ?? []],
			});
		}
	}

	return fileData;
}

const main = () => runTask('File/info', async () => {
	const [zhapi, cmapi] = await Promise.all([
		createAndLogin('zh', 'bot'),
		createAndLogin('cm', 'bot'),
	]);

	const [{ badCatSet, prefixRegex, noCatSet }, noBotsUser, lastTime] = await Promise.all([
		loadFileInfoConfig(zhapi),
		fetchNoBotsUsers(zhapi),
		getTimeData('file-info'),
	]);

	const gaistart = lastTime['file-info'],
		gaiend = new Date(Date.now() - 5 * 60 * 1000).toISOString();
	if (Date.parse(gaiend) <= Date.parse(gaistart)) {
		return;
	}

	const fileData = await collectFileInfoPages(cmapi, gaistart, gaiend);

	if (fileData.size) {
		const ctx: FileCheckContext = {
			zhapi,
			cmapi,
			badCatSet,
			prefixRegex,
			noCatSet,
			noBotsUser,
			badCatUser: new Set<string>(),
			titleUser: new Set<string>(),
			linkUser: new Set<string>(),
			noCatUser: new Set<string>(),
		};
		const appendtext = (await mapLimit([...fileData.values()], 3, (page) => processFilePage(page, ctx))).join('');
		if (appendtext) {
			await safePostWithToken(zhapi, 'csrf', {
				action: 'edit',
				pageid: '541069',
				summary: 'log: file-info',
				appendtext,
				tags: 'Bot',
				bot: true,
				minor: true,
				watchlist: 'nochange',
			}, {
				required: true,
				retry: 50,
			});
		}
	}

	if (!process.exitCode) {
		await editTimeData('file-info', gaiend);
	}

});

if (import.meta.main) {
	await main();
}
