import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { findBlockedRightsCandidates, hasOldSitewideBlock } from '#moegirl/lib/blocked-remove-userrights.ts';

await runTask('Blocked/removeUserrights', async () => {
	const api = await createAndLogin('zh', 'abot');
	const cutoff = Date.now() - 7 * DAY_MS;
	const candidates = await findBlockedRightsCandidates(api);

	await mapLimit(candidates, 5, async (candidate) => {
		if (!await hasOldSitewideBlock(api, candidate, cutoff)) {
			return;
		}
		await safePostWithToken(api, 'userrights', {
			action: 'userrights',
			userid: candidate.userid,
			remove: 'goodeditor|honoredmaintainer|techeditor|manually-confirmed|file-maintainer|extendedconfirmed',
			reason: '无限期封禁',
			tags: 'Bot',
		}, {
			retry: 50,
		});
	});
});
