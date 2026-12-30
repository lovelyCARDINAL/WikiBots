import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { postWithTokenOrSkipProtected } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';

function readImageSrc(page: unknown): string | undefined {
	if (!page || typeof page !== 'object' || Array.isArray(page)) {
		throw new Error('Expected a page object in each homepage group');
	}
	if (!('imageSrc' in page) || page.imageSrc === undefined) {
		if (!('title' in page) || typeof page.title !== 'string' || !page.title.trim()) {
			throw new Error('Expected a title for a homepage entry without imageSrc');
		}
		return undefined;
	}
	if (typeof page.imageSrc !== 'string') {
		throw new Error('Expected a string imageSrc on each homepage entry');
	}
	return page.imageSrc;
}

function findImageSrc(data: unknown): string[] {
	if (!data || typeof data !== 'object' || !('index' in data) || !Array.isArray(data.index)) {
		throw new Error('Expected a homepage index array');
	}
	const matches: string[] = [];
	for (const group of data.index as unknown[]) {
		if (!group || typeof group !== 'object' || !('pages' in group) || !Array.isArray(group.pages)) {
			throw new Error('Expected a pages array in each homepage group');
		}
		for (const page of group.pages as unknown[]) {
			const imageSrc = readImageSrc(page);
			if (imageSrc !== undefined) {
				matches.push(imageSrc);
			}
		}
	}
	const regex = /(?:(?:app)\.moegirl\.org|aojiaostudio\.com|storage\.moegirl\.org(?=.*\/moegirl\/(?!commons\/|en\/|ja\/|library\/)))/i;
	// Homepage uploads are served directly and have no Commons file page to protect.
	const directUpload = /^https:\/\/storage\.moegirl\.org\.cn\/console-plus\/uploads\//i;
	return matches.filter((match) => match.trim() && !regex.test(match) && !directUpload.test(match));
}

function getMainpageJson(part: string): Promise<string[]> {
	const url = `https://storage.moegirl.org.cn/homeland/data/${part}.json`;
	return fetchJson(url, 4, `getMainpageJson(${part})`, findImageSrc, { 'user-agent': config.moegirl.useragent });
}

function findImageName(imgSrc: string): { bad_image_info: string; image_name: string } {
	const result = {
		bad_image_info: '',
		image_name: '',
	};
	const regex = /(?:https:\/\/commons\.moegirl\.org\.cn\/thumb\.php\?[^\s=]*=([^&]+))|(?:https:\/\/(?:img|storage)\.moegirl\.org\.cn\/(?:common\/[a-f0-9]\/[a-f0-9]{2}|moegirl\/commons\/[a-f0-9]\/[a-f0-9]{2})\/([^/!?]+))/i;
	const match = imgSrc.match(regex);
	console.log(`Finding image name from src: ${imgSrc}`);
	if (match) {
		const rawName = match[1] || match[2];
		try {
			result.image_name = decodeURIComponent(rawName);
		} catch {
			result.image_name = rawName;
		}
		return result;
	}
	const safeSrc = imgSrc.replace(/[\r\n]/g, ' ').replaceAll('<', '&lt;');
	result.bad_image_info = `* 非法图片：<code><nowiki>${safeSrc}</nowiki></code>\n`;
	return result;
}

async function pageProtect(cmapi: MediaWikiApi, title: string, protections: string, reason: string): Promise<boolean> {
	const result = await postWithTokenOrSkipProtected<{ protect?: { title?: string } }>(cmapi, 'csrf', {
		action: 'protect',
		reason,
		protections,
		title,
		...protections && { expiry: 'infinite' },
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		retry: 50,
		confirm(data) {
			if (!data?.protect?.title) {
				throw new Error(`Could not confirm protection update for ${title}`);
			}
		},
	});
	return Boolean(result);
}

async function pageEdit(zhapi: MediaWikiApi, title: string, text: string, summary: string, sectiontitle?: string): Promise<boolean> {
	const result = await postWithTokenOrSkipProtected(zhapi, 'csrf', {
		action: 'edit',
		title,
		...sectiontitle ? { section: 'new', sectiontitle } : { nocreate: true },
		text,
		tags: 'Bot',
		summary,
		watchlist: 'nochange',
		bot: true,
		notminor: true,
	}, {
		retry: 50,
	});
	return Boolean(result);
}

async function collectHomepageImages(): Promise<{ newImgList: string[]; badImageInfo: string }> {
	const partlist = ['banner-slider', 'topics-acgn', 'topics-weekly-bangumi', 'topics-vtubers', 'topics-music', 'topics-memes', 'topics-others', 'topics-weekly-bangumi-30'];
	const imgSrcGroup = await mapLimit(
		partlist,
		5,
		(part) => getMainpageJson(part),
	);
	const imgSrcList = imgSrcGroup.flat();

	const imgNameList: string[] = [];
	let badImageInfo = '';
	await mapLimit(
		imgSrcList,
		5,
		(imgSrc) => findImageName(imgSrc),
	).then((results) => {
		results.forEach((result) => {
			if (result.image_name) {
				imgNameList.push(`File:${result.image_name}`);
			} else {
				badImageInfo += result.bad_image_info;
			}
		});
	});
	const newImgList = imgNameList.filter((value, index) => imgNameList.indexOf(value) === index);
	newImgList.sort();
	if (!newImgList.length) {
		throw new Error('Homepage feeds returned no recognizable images. Existing protections were not changed.');
	}

	return { newImgList, badImageInfo };
}

async function ensureHomepageImageProtection(cmapi: MediaWikiApi, newImgList: string[], initialBadImageInfo: string): Promise<{ badImageInfo: string; protectionSkipped: boolean }> {
	let badImageInfo = initialBadImageInfo;
	const imgNameLists = splitAndJoin(newImgList, 500);
	let protectionSkipped = false;

	await mapLimit(
		imgNameLists,
		5,
		async (titles) => {
			const { data: { query: { pages } } } = await cmapi.post<{
				query: {
					pages: Record<string, { title: string; missing?: boolean; redirect?: boolean; protection: unknown[] }>;
				};
			}>({
				prop: 'info',
				titles,
				inprop: 'protection',
			}, {
				retry: 15,
			});

			await mapLimit(
				Object.values(pages),
				5,
				async (item) => {
					if (item.missing) {
						badImageInfo += `* 页面不存在：${item.title}\n`;
					} else if (item.redirect) {
						badImageInfo += `* 重定向页面：${item.title}\n`;
					} else if (!item.protection.length) {
						if (!await pageProtect(cmapi, item.title, 'edit=patrolleredit|move=sysop|upload=sysop', '首页图片')) {
							protectionSkipped = true;
						}
					}
				},
			);
		},
	);

	return { badImageInfo, protectionSkipped };
}

async function publishHomepageImageInventory(zhapi: MediaWikiApi, cmapi: MediaWikiApi, newImgList: string[]): Promise<void> {
	const { data: { parse: { wikitext } } } = await zhapi.post<{
		parse: { wikitext: string };
	}>({
		action: 'parse',
		page: 'User:星海子/BotData/mainpageImage.json',
		prop: 'wikitext',
	}, {
		retry: 15,
	});
	const originImgList = JSON.parse(wikitext).sort() as string[];

	if (JSON.stringify(newImgList) === JSON.stringify(originImgList)) {
		console.log('No change!');
	} else {
		if (!await pageEdit(zhapi, 'User:星海子/BotData/mainpageImage.json', JSON.stringify(newImgList), '更新首页图片数据')) {
			markTaskIncomplete('撤销旧首页图片保护', '首页图片名单受保护，未发布新名单。');
			return;
		}

		const delImgList = originImgList.filter((imgName) => !newImgList.includes(imgName));
		if (delImgList.length) {
			await mapLimit(
				delImgList,
				5,
				async (title) => {
					await pageProtect(cmapi, title, '', '不再作为首页图片');
				},
			);
		}
	}

}

export async function main(login = createAndLogin): Promise<void> {
	const { newImgList, badImageInfo } = await collectHomepageImages();

	const [cmapi, zhapi] = await Promise.all([
		login('cm', 'abot'),
		login('zh', 'abot'),
	]);

	const protectedImages = await ensureHomepageImageProtection(cmapi, newImgList, badImageInfo);
	const { protectionSkipped } = protectedImages;
	if (protectedImages.badImageInfo) {
		await pageEdit(zhapi, 'User_talk:星海子/MainpageImage.json', protectedImages.badImageInfo, '报告问题图片', '{{subst:#time:Y年n月j日|||1}}');
	} else {
		console.log('No bad image!');
	}

	if (protectionSkipped) {
		markTaskIncomplete('发布首页图片名单及撤销旧保护', '部分首页图片受保护，无法设置所需保护；保留原名单及原保护。');
		return;
	}

	await publishHomepageImageInventory(zhapi, cmapi, newImgList);
}

if (import.meta.main) {
	await runTask('File/mainpageImages', main);
}
