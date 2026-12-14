import { createAndLogin } from '#lib/api/createApi.ts';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { getNavboxNameContinuation, processNavboxNameBatches } from '#lib/wiki/navbox-name-continuation.ts';
import { discoverMoegirlNavboxPages, planMoegirlNavboxName } from './lib/navbox-fix-name.ts';

await runTask('Navbox/fixName', async () => {
	const continuation = getNavboxNameContinuation();
	const api = await createAndLogin('zh', 'ibot');

	const discover = () => discoverMoegirlNavboxPages(api);
	const apply = async (pageids: string | number[]): Promise<void> => {
		type Page = { ns: number; title: string; redirect?: boolean; revisions?: Array<{ revid: number; content?: string }> };
		const pages: Page[] = [];
		for await (const data of paginateReadableRevisions<{ query?: { pages?: Page[] } }>(api, {
			prop: 'info|revisions',
			pageids: typeof pageids === 'string' ? pageids : pageids.map(String),
			rvprop: 'ids|content',
		}, { retry: 25 })) {
			if (data.warnings || !Array.isArray(data.query?.pages)) {
				throw new Error('萌百未返回完整的 Navbox 最新修订');
			}
			pages.push(...data.query.pages);
		}
		await mapLimit(pages, 5, async ({ ns, title, redirect, revisions }) => {
			const revision = revisions?.[0];
			if (ns !== 10 || redirect || !revision?.revid || typeof revision.content !== 'string') {
				return;
			}
			const { content, revid } = revision;
			const plan = planMoegirlNavboxName(content, title);
			if (plan) {
				await safePostWithToken(api, 'csrf', {
					action: 'edit',
					title,
					text: plan.text,
					baserevid: revid,
					nocreate: true,
					bot: true,
					tags: 'Bot',
					watchlist: 'nochange',
					summary: `修复Navbox模板name参数${plan.count > 1 ? `：共${plan.count}个导航模板` : ''}`,
				}, {
					retry: 50,
				});
			}
		});
	};
	if (continuation) {
		await processNavboxNameBatches(continuation, discover, apply);
	} else {
		await mapLimit(splitAndJoin(await discover(), 500), 5, (pageIds) => apply(pageIds));
	}
});
