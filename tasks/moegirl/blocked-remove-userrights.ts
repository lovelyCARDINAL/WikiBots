import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwAllUser, MwQueryResponse } from '#lib/types/mediawiki.d.ts';

await runTask('Blocked/removeUserrights', async () => {
	const api = await createAndLogin('zh', 'abot');

	const { data: { query: { allusers } } } = await api.post<MwQueryResponse<{
		allusers: Array<Required<Pick<MwAllUser, 'userid'>> & MwAllUser>;
	}>>({
		list: 'allusers',
		augroup: 'manually-confirmed|extendedconfirmed',
		auprop: 'blockinfo',
		aulimit: 'max',
	}, {
		retry: 15,
	});

	const cutoff = Date.now() - 7 * DAY_MS;
	const userids: number[] = allusers
		.filter(({ blockexpiry, blockedtimestamp }) => blockexpiry === 'infinity' && blockedtimestamp !== undefined && Date.parse(blockedtimestamp) < cutoff)
		.map(({ userid }) => userid);

	await mapLimit(userids, 5, async (userid) => {
		await safePostWithToken(api, 'userrights', {
			action: 'userrights',
			userid,
			remove: 'goodeditor|honoredmaintainer|techeditor|manually-confirmed|file-maintainer|extendedconfirmed',
			reason: '无限期封禁',
			tags: 'Bot',
		}, {
			retry: 50,
			noCache: true,
		});
	});

});
