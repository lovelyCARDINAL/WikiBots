import { env } from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin, type SiteKey } from '#lib/api/createApi.ts';
import { fetchReadableRevisionPages } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';

const site = (env.SITE || 'zh') as Extract<SiteKey, 'zh' | 'cm'>;

const regexMap = {
	'180e': /[\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\u3164\uFEFF]+/g,
	3164: /[\u180E\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\uFEFF]+/g,
	'default': /[\u180E\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\u3164\uFEFF]+/g,
};

const replaceSpecialCharacters = (wikitext: string, pageid: number, setting: Record<string, number[] | undefined>): string => {
	switch (true) {
		case setting['180e']?.includes(pageid):
			return wikitext.replaceAll(regexMap['180e'], '');
		case setting['3164']?.includes(pageid):
			return wikitext.replaceAll(regexMap['3164'], '');
		default:
			return wikitext.replaceAll(regexMap.default, '');
	}
};

export async function cleanInvisibleCharacterPage(
	api: MediaWikiApi,
	pageid: number,
	wikitext: string,
	setting: Record<string, number[] | undefined>,
): Promise<void> {
	const text = replaceSpecialCharacters(wikitext, pageid, setting);
	if (text === wikitext) {
		return;
	}
	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		pageid,
		text,
		minor: true,
		bot: true,
		nocreate: true,
		tags: 'Bot',
		summary: '移除不可见字符',
		watchlist: 'nochange',
	}, {
		retry: 50,
	});
}

async function cleanInvisibleCharacters(): Promise<void> {
	const api = await createAndLogin(site, 'bot');
        
	const { data: { query: { recentchanges, pages: [{ revisions: [{ content }] }] } } } = await api.post<{
		query: {
			recentchanges: Array<{ pageid: number }>;
			pages: Array<{ revisions: Array<{ content: string }> }>;
		};
	}>({
		prop: 'revisions',
		titles: 'User:星海子/BotConfig/invisibleCharacter.json',
		rvprop: 'content',
		list: 'recentchanges',
		rcprop: 'timestamp|ids',
		rcend: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
		rclimit: 'max',
		rcnamespace: '*',
		rctag: 'invisibleCharacter',
		rctoponly: true,
	}, {
		retry: 15,
	});

	const setting = JSON.parse(content || '{}');
	const pagelists = splitAndJoin(
		recentchanges.map(({ pageid }: { pageid: number }) => pageid),
		500,
	);
	if (pagelists.length) {
		await mapLimit(pagelists, 5, async (pagelist) => {
			const pages = await fetchReadableRevisionPages<{ pageid: number; revisions?: Array<{ content?: string }> }>(api, {
				prop: 'revisions',
				pageids: pagelist,
				rvprop: 'content',
			}, {
				retry: 15,
			});
			await mapLimit(pages, 5, async (page) => {
				const { pageid, revisions } = page;
				const wikitext = revisions?.[0]?.content;
				if (typeof wikitext === 'string') {
					await cleanInvisibleCharacterPage(api, pageid, wikitext, setting);
				}
			});
		});
	} else {
		console.log('No pages has invisible characters.');
	}

}
if (import.meta.main) {
	await runTask('Clean/invisibleCharacter', cleanInvisibleCharacters);
}
