import process from 'node:process';
import clientLogin from '#lib/api/clientLogin.ts';
import { createApi } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertRevisionDeleteSuccess } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { editTimeData, getTimeData } from '#lib/runtime/lastTime.ts';
import logger from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { privateWikiError } from '#lib/runtime/wikiLogPolicy.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import {
	assertSuppressedLogIds,
	deleteAvatar,
	hideAbuseLog,
	hidePages,
	logRevisionSuppressionCounts,
	queryAvatarDeletionLogs,
	queryLogs,
} from './lib/suppress-helper.ts';

const zhapi = createApi('zh');
const cmapi = createApi('cm');

await runTask('Suppress/userLog', async () => {
	const actor = config.moegirl.sites.cm.sbot.account;
	await Promise.all([
		clientLogin(zhapi, actor, config.moegirl.password),
		clientLogin(cmapi, actor, config.moegirl.password),
	]);

	const lastTime = await getTimeData('hide-user-log');
	const leend = lastTime['hide-user-log'],
		lestart = new Date().toISOString();

	const userlist = await Promise.all([
		queryLogs(zhapi, 'suppress/block', leend, lestart),
		queryLogs(zhapi, 'suppress/reblock', leend, lestart),
	]).then((result) => [...new Set(result.flat()
		.map((title) => title.replace(/^User:/, '')))]);

	const operations = ['用户页监督', '滥用日志隐藏', '头像处理'] as const;
	const batches = await mapLimit(userlist, 3, async (user) => {
		const results = await Promise.allSettled([
			hidePages(zhapi, user),
			hideAbuseLog(zhapi, user),
			deleteAvatar(cmapi, user),
		]);
		for (const [index, result] of results.entries()) {
			if (result.status === 'rejected') {
				logger.error(`${operations[index]}失败`, privateWikiError(result.reason));
				process.exitCode = 1;
			}
		}
		return results;
	});
	for (const [index, label] of operations.entries()) {
		const succeeded = batches.filter((results) => results[index]?.status === 'fulfilled').length;
		logger.info(`${label}：批次成功 ${succeeded}，失败 ${batches.length - succeeded}`);
	}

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
		queryAvatarDeletionLogs(cmapi, actor, leend, avatarScanEnd).catch(() => {
			throw new Error('Cannot confirm avatar deletion log scan');
		}),
	]).then((result) => [...new Set(result.flat(2))]);

	await mapLimit(splitAndJoin(idlist, 500), 3, async (ids) => {
		try {
			const { data } = await cmapi.postWithToken<{
				revisiondelete?: { status?: string; items?: Array<{ status: string; id: number }> };
			}>('csrf', {
				action: 'revisiondelete',
				type: 'logging',
				ids,
				hide: 'content|user|comment',
				suppress: 'yes',
				reason: 'test',
				tags: 'Bot',
			}, { retry: 50 });
			logRevisionSuppressionCounts(data, ids.split('|').length);
			assertRevisionDeleteSuccess(data, ids.split('|').length);
			assertSuppressedLogIds(data, ids);
		} catch (error) {
			const reason = privateWikiError(error);
			recordWriteFailure(`revisiondelete(logging: ${ids.split('|').length} 条)`, reason);
			console.error(reason);
			process.exitCode = 1;
		}
	});

	if (!process.exitCode) {
		await editTimeData('hide-user-log', lestart);
	}

}, { privateLogs: true });
