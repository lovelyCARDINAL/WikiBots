import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { isUtcSunday } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';

async function watch(api: MediaWikiApi, titles: string, unwatch = false) {
	await safePostWithToken(api, 'watch', {
		action: 'watch',
		titles,
		unwatch,
	}, {
		retry: 50,
		noCache: true,
	});
}

await runTask('Personal/watch', async () => {
	const api = await createAndLogin('zh', 'main');

	let watchlist = await (async () => {
		const { data: { query: { allusers } } } = await api.post<{
			query: { allusers: Array<{ name: string }> };
		}>({
			list: 'allusers',
			augroup: ['sysop', 'bot', 'patroller', 'staff', 'techeditor', 'interface-admin'],
			aulimit: 'max',
		}, {
			retry: 15,
		});
		return allusers.map(({ name }) => `User:${name}`);
	})();

	const { data: { query: { categorymembers } } } = await api.post<{
		query: { categorymembers: Array<{ title: string }> };
	}>({
		list: 'categorymembers',
		cmpageid: '374746',
		cmprop: 'title',
		cmnamespace: '*',
		cmlimit: 'max',
	}, {
		retry: 15,
	});
	watchlist.push(...categorymembers.map((member) => member.title));

	watchlist = splitAndJoin(watchlist, 50);
	await mapLimit(
		watchlist,
		5,
		(result) => watch(api, result),
	);

	if (isUtcSunday()) {
		const { data: { watchlistraw: talklist } } = await api.post<{
			watchlistraw: Array<{ title: string }>;
		}>({
			list: 'watchlistraw',
			wrnamespace: '5',
			wrlimit: 'max',
			wrfromtitle: '萌娘百科_talk:讨论版',
			wrtotitle: '萌娘百科_talk:讨论页面',
		}, {
			retry: 15,
		});
		const unwatchlist = splitAndJoin(
			talklist
				.filter((member) => member.title.includes('存档'))
				.map((member) => member.title),
			50,
		);
		await mapLimit(
			unwatchlist,
			5,
			(result) => watch(api, result, true),
		);
	}
});