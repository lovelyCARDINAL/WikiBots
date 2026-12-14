import process from 'node:process';
import clientLogin from '#lib/api/clientLogin.ts';
import { createApi } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import config from '#lib/config/index.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { getTimeData, editTimeData } from '#lib/runtime/lastTime.ts';
import logger, { c } from '#lib/runtime/logger.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { hideAbuseLogIds } from './lib/suppress-helper.ts';

const api = createApi('zh');

await runTask('Suppress/pageLog', async () => {
	await clientLogin(api, config.moegirl.sites.zh.sbot.account, config.moegirl.password);

	const lastTime = await getTimeData('hide-page-log');
	const leend = lastTime['hide-page-log'],
		lestart = new Date().toISOString();

	let retry = 0;
	let remainingIds = 0;
	const maxAttempts = 30;
	while (retry <= maxAttempts) {
		logger.group(`Retry: ${retry}`);
		const titles = await (async () => {
			const result = [];
			for await (const data of paginate(api, {
				list: 'logevents',
				leprop: 'title|comment',
				leaction: 'suppress/delete',
				lestart,
				leend,
				lelimit: 'max',
			})) {
				if (data?.query?.logevents) {
					result.push(...data.query.logevents);
				}
			}
			return [...new Set(result.map(({ title, comment }) => comment !== '被隐藏的用户' && title).filter(Boolean))];
		})();
		logger.info(`titles: ${c.num(titles.length)}`);

		const ids = await mapLimit(titles, 5, async (title) => {
			const result: Array<{ id: number; hidden?: boolean }> = [];
			for await (const data of paginate(api, {
				list: 'abuselog',
				afltitle: title,
				afllimit: 'max',
				aflprop: 'ids|hidden',
			})) {
				if (data?.query?.abuselog) {
					result.push(...data.query.abuselog);
				}
			}
			return result.filter(({ hidden }) => !hidden).map(({ id }) => id);
		}).then((result) => result.flat());

		logger.info(`ids: ${c.num(ids.length)}`);
		remainingIds = ids.length;
		if (!ids.length || retry === maxAttempts) {
			logger.groupEnd();
			break;
		}

		await hideAbuseLogIds(api, ids, '被隐藏的页面');
		logger.groupEnd();

		retry++;
	}

	if (remainingIds > 0) {
		logger.error(`Failed to hide ${remainingIds} abuse log(s) after ${retry} retries.`);
		process.exitCode = 1;
	} else {
		await editTimeData('hide-page-log', lestart);
	}
}, { privateLogs: true });
