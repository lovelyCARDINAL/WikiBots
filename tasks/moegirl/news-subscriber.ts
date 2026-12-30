import { createAndLogin } from '#lib/api/createApi.ts';
import { withReadablePage } from '#lib/api/pageReadProtection.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { isInactiveSince } from '#lib/api/userActivity.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';

const time = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

await runTask('News/subscriber', async () => {
	const api = await createAndLogin('zh', 'bot');

	const pageids = ['488029', '525904'];

	await Promise.all(pageids.map(async (pageid) => {

		const response = await withReadablePage(`pageid=${pageid}`, () => api.post<{
			parse?: { wikitext?: string };
		}>({
			action: 'parse',
			pageid,
			prop: 'wikitext',
			section: '1',
		}, {
			retry: 15,
		}));
		const wikitext = response?.data?.parse?.wikitext;
		if (!wikitext) {
			return;
		}

		const userlist = await (async () => {
			const data: string[] = [];
			const regex = /\[\[User talk:(.+?)(?:\/.+?)?\]\]/g;
			const matches = Array.from(wikitext.matchAll(regex));
			await mapLimit(matches, 5, async (match) => {
				const user = match[1];
				if (await isInactiveSince(api, user, time)) {
					data.push(user);
				}
			});
			return data;
		})();
		
		if (userlist.length) {
			const userlistString = userlist.map((user) => user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
			const userRegex = new RegExp(`#[ _]\\[\\[User[ _]talk:(${userlistString})(\\/[^\\]]+)?\\]\\]\n`, 'gi');
			const text = wikitext.replace(userRegex, '');
			
			await safePostWithToken(api, 'csrf', {
				action: 'edit',
				pageid,
				text,
				section: '1',
				summary: '移除超过90日不活跃的订阅者',
				tags: 'Bot',
				notminor: true,
				bot: true,
				nocreate: true,
				watchlist: 'nochange',
			}, {
				retry: 50,
			});
		}
	}));

});