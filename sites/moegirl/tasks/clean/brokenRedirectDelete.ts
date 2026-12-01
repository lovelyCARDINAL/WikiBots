import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwQueryResponse } from '#lib/types/mediawiki.d.ts';

await runTask('Clean/brokenRedirectDelete', async () => {
	const api = await createAndLogin('zh', 'abot');
		
	const { data } = await api.post<MwQueryResponse<{
		querypage?: { results?: Array<{ ns: number; title: string }> };
	}>>({
		list: 'querypage',
		qppage: 'BrokenRedirects',
		qplimit: 'max',
	}, {
		retry: 15,
	});
	const results = data?.query?.querypage?.results ?? [];
	if (results.length) {
		await mapLimit(results, 5, async (item) => {
			if (item.ns === 2 || Number(item.title) % 2 === 1) {
				await safePostWithToken(api, 'csrf', {
					action: 'delete',
					title: item.title,
					reason: '受损重定向',
					tags: 'Bot',
					watchlist: 'nochange',
				}, {
					retry: 50,
					noCache: true,
				});
			}
		});
	} else {
		console.log('No broken redirect.');
	}
});
