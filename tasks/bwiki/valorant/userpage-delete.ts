import process from 'node:process';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { warnPageProtection } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';

await runTask('bwiki/valorant/userpageDelete', async () => {
	const api = await createAndLogin('bwiki:valorant', 'bot');

	const pageDelete = async (pageid: number): Promise<void> => {
		const { data } = await api.postWithToken('csrf', {
			action: 'delete',
			pageid,
			reason: '自动删除悬挂{{[[Template:ns2d|ns2d]]}}的用户页面',
			tags: 'Bot',
			watchlist: 'nochange',
		}, {
			retry: 50,
		});
		console.log(JSON.stringify(data));
	};

	const pageids = new Set<number>();
	for await (const data of paginate<{
		query?: { pages?: Array<{ transcludedin?: Array<{ pageid: number }> }> };
	}>(api, {
		prop: 'transcludedin',
		titles: 'Template:Ns2d',
		tiprop: 'pageid',
		tinamespace: '2',
		tilimit: 'max',
	})) {
		for (const { transcludedin } of data.query?.pages ?? []) {
			for (const { pageid } of transcludedin ?? []) {
				pageids.add(pageid);
			}
		}
	}
	if (pageids.size === 0) {
		console.log('The pages that embed the {{ns2d}} do not exist currently.');
	} else {
		await mapLimit([...pageids], 3, async (pageid) => {
			try {
				await pageDelete(pageid);
			} catch (error) {
				if (warnPageProtection(error, `删除页面 ${pageid}`)) {
					return;
				}
				console.error(`Failed to delete page ${pageid}:`, error instanceof Error ? error.message : String(error));
				process.exitCode = 1;
			}
		});
	}
});
