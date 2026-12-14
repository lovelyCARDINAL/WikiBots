import process from 'node:process';
import clientLogin from '#lib/api/clientLogin.ts';
import { createApi } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertRevisionDeleteSuccess } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { editTimeData, getTimeData } from '#lib/runtime/lastTime.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import {
	assertSuppressedLogIds,
	deleteAvatar,
	hideAbuseLog,
	hidePages,
	queryAvatarDeletionLogs,
	queryLogs,
} from './lib/suppress-helper.ts';

const zhapi = createApi('zh');
const cmapi = createApi('cm');

await runTask('Suppress/userLog', async () => {
	await Promise.all([
		clientLogin(zhapi, config.moegirl.sites.cm.sbot.account, config.moegirl.password),
		clientLogin(cmapi, config.moegirl.sites.cm.sbot.account, config.moegirl.password),
	]);

	const { data: identity } = await cmapi.post<{ query?: { userinfo?: { id: number; name: string } } }>({ meta: 'userinfo' });
	const actor = identity.query?.userinfo;
	if (!actor?.id || !actor.name) {
		throw new Error('Cannot confirm authenticated avatar deletion account');
	}

	const lastTime = await getTimeData('hide-user-log');
	const leend = lastTime['hide-user-log'],
		lestart = new Date().toISOString();

	const userlist = await Promise.all([
		queryLogs(zhapi, 'suppress/block', leend, lestart),
		queryLogs(zhapi, 'suppress/reblock', leend, lestart),
	]).then((result) => [...new Set(result.flat()
		.map((title) => title.replace(/^User:/, '')))]);

	await mapLimit(userlist, 3, async (user) => {
		const results = await Promise.allSettled([
			hidePages(zhapi, user),
			hideAbuseLog(zhapi, user),
			deleteAvatar(cmapi, user),
		]);
		for (const result of results) {
			if (result.status === 'rejected') {
				console.error('Failed to complete account suppression');
				process.exitCode = 1;
			}
		}
	});

	// Scan through this run's avatar deletions, but advance only to the initial discovery bound.
	const avatarScanEnd = new Date().toISOString();
	const idlist = await Promise.all([
		mapLimit(userlist, 3, async (user) => {
			const result = [];
			for await (const data of paginate(cmapi, {
				list: 'logevents',
				leprop: 'ids',
				leuser: user.replace('User:', ''),
				lelimit: 'max',
			})) {
				if (data?.query?.logevents) {
					result.push(...data.query.logevents);
				}
			}
			return result
				.filter(({ suppressed }) => !suppressed)
				.map(({ logid }) => logid)
				.filter((id): id is number => typeof id === 'number');
		}),
		queryAvatarDeletionLogs(cmapi, actor.name, leend, avatarScanEnd).catch(() => {
			throw new Error('Cannot confirm avatar deletion log scan');
		}),
	]).then((result) => [...new Set(result.flat(2))]);

	await mapLimit(splitAndJoin(idlist, 500), 3, async (ids) => {
		try {
			const { data } = await cmapi.postWithToken<{
				revisiondelete?: { status?: string; items?: Array<{ status: string; id: number; action: string; type: string }> };
			}>('csrf', {
				action: 'revisiondelete',
				type: 'logging',
				ids,
				hide: 'content|user|comment',
				suppress: 'yes',
				reason: 'test',
				tags: 'Bot',
			}, { retry: 50 });
			assertRevisionDeleteSuccess(data, ids.split('|').length);
			assertSuppressedLogIds(data, ids);
		} catch {
			const reason = 'Log suppression not confirmed';
			recordWriteFailure(`revisiondelete(logging: ${ids.split('|').length} 条)`, reason);
			console.error(reason);
			process.exitCode = 1;
		}
	});

	if (!process.exitCode) {
		await editTimeData('hide-user-log', lestart);
	}

});
