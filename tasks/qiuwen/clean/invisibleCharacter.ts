import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { fetchConfigJson, withBotSummary } from '#qiuwen/lib/bot.ts';

const CONFIG_TITLE = 'User:星海/Bot/invisibleCharacter.json';
const INVISIBLE_CHAR_TAG = 'Unicode不可见字符';

const regexMap = {
	'180e': /[\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\u3164\uFEFF]+/g,
	3164: /[\u180E\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\uFEFF]+/g,
	'default': /[\u180E\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\u3164\uFEFF]+/g,
};

export const replaceSpecialCharacters = (
	wikitext: string,
	pageid: number,
	setting: Record<string, number[] | undefined>,
): string => {
	switch (true) {
		case setting['180e']?.includes(pageid):
			return wikitext.replaceAll(regexMap['180e'], '');
		case setting['3164']?.includes(pageid):
			return wikitext.replaceAll(regexMap['3164'], '');
		default:
			return wikitext.replaceAll(regexMap.default, '');
	}
};

if (import.meta.main) {
	await runTask('qiuwen/clean/invisibleCharacter', async () => {
		const api = await createAndLogin('qiuwen', 'bot');

		const [setting, pageids] = await Promise.all([
			fetchConfigJson<Record<string, number[] | undefined>>(api, CONFIG_TITLE, {}),
			(async () => {
				const ids = new Set<number>();
				for await (const data of paginate<{
					query?: { recentchanges?: Array<{ pageid?: number }> };
				}>(api, {
					list: 'recentchanges',
					rcprop: 'timestamp|ids',
					rcend: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
					rclimit: 'max',
					rcnamespace: '*',
					rctag: INVISIBLE_CHAR_TAG,
					rctoponly: true,
				})) {
					for (const rc of data?.query?.recentchanges || []) {
						if (typeof rc.pageid === 'number') {
							ids.add(rc.pageid);
						}
					}
				}
				return [...ids];
			})(),
		]);

		const pagelists = splitAndJoin(pageids, 500);
		if (!pagelists.length) {
			console.log('No pages have invisible characters.');
			return;
		}

		await Promise.all(pagelists.map(async (pagelist) => {
			const { data: { query } } = await api.post<{
				query?: { pages?: Array<{ pageid: number; revisions?: Array<{ content?: string }> }> };
			}>({
				prop: 'revisions',
				pageids: pagelist,
				rvprop: 'content',
			}, { retry: 15 });

			await Promise.all((query?.pages ?? []).map(async ({ pageid, revisions }) => {
				const wikitext = revisions?.[0]?.content;
				if (typeof wikitext !== 'string') {
					return;
				}
				const cleaned = replaceSpecialCharacters(wikitext, pageid, setting);
				if (cleaned === wikitext) {
					return;
				}
				await safePostWithToken(api, 'csrf', {
					action: 'edit',
					pageid,
					text: cleaned,
					minor: true,
					bot: true,
					nocreate: true,
					summary: withBotSummary('移除不可见字符'),
					watchlist: 'nochange',
				}, {
					retry: 50,
					noCache: true,
				});
			}));
		}));
	});
}
