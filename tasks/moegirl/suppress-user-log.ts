import process from 'node:process';
import clientLogin from '#lib/api/clientLogin.ts';
import { createApi } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertRevisionDeleteSuccess, warnPageProtection } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { editTimeData, getTimeData } from '#lib/runtime/lastTime.ts';
import logger from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { privateWikiError } from '#lib/runtime/wikiLogPolicy.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import {
	deleteAvatar,
	hideAbuseLog,
	hidePages,
	logRevisionSuppressionCounts,
	queryLogs,
} from './lib/suppress-helper.ts';

const zhapi = createApi('zh');
const cmapi = createApi('cm');

await runTask('Suppress/userLog', async () => {
	await Promise.all([
		clientLogin(zhapi, config.moegirl.sites.cm.sbot.account, config.moegirl.password),
		clientLogin(cmapi, config.moegirl.sites.cm.sbot.account, config.moegirl.password),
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
				revisiondelete?: { status?: string; items?: Array<{ status: string }> };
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
		} catch (error) {
			if (warnPageProtection(error, 'revisiondelete(logging)')) {
				return;
			}
			const reason = privateWikiError(error);
			recordWriteFailure(`revisiondelete(logging: ${ids.split('|').length} 条)`, reason);
			console.error('revisiondelete(logging) 执行失败:', reason);
			process.exitCode = 1;
		}
	});

	if (!process.exitCode) {
		await editTimeData('hide-user-log', lestart);
	}

}, { privateLogs: true });
