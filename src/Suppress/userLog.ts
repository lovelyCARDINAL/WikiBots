import process from 'process';
import mapLimit from '../utils/common/concurrency.ts';
import { editTimeData, getTimeData } from '../utils/common/lastTime.ts';
import splitAndJoin from '../utils/common/splitAndJoin.ts';
import clientLogin from '../utils/core/clientLogin.ts';
import config from '../utils/core/config.ts';
import { createApi } from '../utils/core/createApi.ts';
import paginate from '../utils/core/paginate.ts';
import { assertRevisionDeleteSuccess } from '../utils/core/retry.ts';
import {
	deleteAvatar,
	hideAbuseLog,
	hidePages,
	queryLogs,
} from '../utils/wiki/suppressHelper.ts';

const zhapi = createApi('zh');
const cmapi = createApi('cm');

(async () => {
	console.log(`Start time: ${new Date().toISOString()}`);

	await Promise.all([
		clientLogin(zhapi, config.cm.sbot.account, config.password),
		clientLogin(cmapi, config.cm.sbot.account, config.password),
	]);

	const lastTime = await getTimeData('hide-user-log');
	const leend = lastTime['hide-user-log'],
		lestart = new Date().toISOString();

	const userlist = await Promise.all([
		queryLogs(zhapi, 'suppress/block', leend, lestart),
		queryLogs(zhapi, 'suppress/reblock', leend, lestart),
	]).then((result) => [...new Set(result.flat()
		.filter((title): title is string => typeof title === 'string')
		.map((title) => title.replace(/^User:/, '')))]);

	await mapLimit(userlist, 3, async (user) => {
		const results = await Promise.allSettled([
			hidePages(zhapi, user),
			hideAbuseLog(zhapi, user),
			deleteAvatar(cmapi, user),
		]);
		for (const result of results) {
			if (result.status === 'rejected') {
				console.error(`Failed to suppress records for ${user}:`, result.reason instanceof Error ? result.reason.message : String(result.reason));
				process.exitCode = 1;
			}
		}
	});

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
		queryLogs(cmapi, 'avatar/delete', new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()),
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
			}, { retry: 50, noCache: true });
			console.log(JSON.stringify(data.revisiondelete?.items
				?.map(({ status, id, action, type }) => ({ status, id, action, type }))));
			assertRevisionDeleteSuccess(data, ids.split('|').length);
		} catch (error) {
			console.error('revisiondelete(logging) 执行失败:', error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	});

	if (!process.exitCode) {
		await editTimeData('hide-user-log', lestart);
	}

	console.log(`End time: ${new Date().toISOString()}`);
})();
