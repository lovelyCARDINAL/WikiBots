import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess, warnPageProtection } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';

const SITE_LIST = ['zh', 'cm'] as const;

await runTask('Category/redirectTemplate', async () => {
	await Promise.all(SITE_LIST.map(async (site) => {
		const api = await createAndLogin(site, 'bot');

		const categorymembers = await (async () => {
			const result: Array<{ pageid: number; title: string }> = [];
			for await (const data of paginate(api, {
				list: 'categorymembers',
				cmtitle: 'Category:已重定向的分类',
				cmprop: 'ids|title',
				cmnamespace: '14',
				cmlimit: 'max',
			})) {
				if (data.query?.categorymembers) {
					result.push(...data.query.categorymembers.filter((m): m is { pageid: number; title: string } => typeof m.pageid === 'number' && typeof m.title === 'string'));
				}
			}
			return result;
		})();

		const allredirects = await (async () => {
			const result: Array<{ fromid: number; title: string }> = [];
			for await (const data of paginate(api, {
				list: 'allredirects',
				arprop: 'title|ids',
				arnamespace: '14',
				arlimit: 'max',
			})) {
				if (data.query?.allredirects) {
					result.push(...data.query.allredirects.filter((r): r is { fromid: number; title: string } => typeof r.fromid === 'number' && typeof r.title === 'string'));
				}
			}
			return result;
		})();

		const pageids = allredirects
			.map(({ fromid }) => fromid)
			.filter((fromid) => !categorymembers
				.map(({ pageid }) => pageid)
				.some((pageid) => pageid === fromid));
		
		if (!pageids.length) {
			return;
		}

		interface RedirectTargetPage {
			title: string;
			redirects?: Array<{ ns: number; pageid: number }>;
		}
		const { data: { query: { pages } } } = await api.post<{
			query: { pages: RedirectTargetPage[] };
		}>({
			prop: 'redirects',
			pageids: pageids.map(String),
			redirects: true,
			rdprop: 'pageid|title',
			rdlimit: 'max',
		}, {
			retry: 15,
		});

		const result = pages.flatMap((item) => (item?.redirects ?? [])
			.filter((redirect) => redirect.ns === 14 && pageids.includes(redirect.pageid))
			.map((redirect): [number, string] => [redirect.pageid, item.title]),
		);
			
		await mapLimit(
			result,
			5,
			async ([pageid, target]) => {
				try {
					const { data } = await api.postWithToken('csrf', {
						action: 'edit',
						pageid,
						text: `#Redirect [[:${target}]]\n{{Cr|${target.replace('Category:', '')}}}`,
						minor: true,
						bot: true,
						nocreate: true,
						tags: 'Bot',
						summary: `添加至「[[:${target}]]」的[[Template:分类重定向|分类重定向]]`,
						watchlist: 'nochange',
					}, {
						retry: 50,
					});
					assertEditSuccess(data);
					console.log(JSON.stringify(data));
				} catch (error) {
					if (warnPageProtection(error, `${site} ${pageid}`)) {
						return;
					}
					const reason = error instanceof Error ? error.message : String(error);
					recordWriteFailure(`${site} ${pageid}`, reason);
					console.error(`${site} ${pageid} 编辑失败:`, reason);
					process.exitCode = 1;
				}
			},
		);
	}));
});
