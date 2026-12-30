import { load } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import { isRetryableReadError } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { withRetry } from '#lib/api/retry.ts';
import logger, { c } from '#lib/runtime/logger.ts';

export const hideAbuseLogIds = async (api: MediaWikiApi, ids: number[], reason: string): Promise<void> => {
	if (!ids.length) {
		return;
	}
	const wpEditToken = await withRetry(() => api.getToken('csrf'), 10, 'hideAbuseLogIds:getToken', isRetryableReadError);
	if (!wpEditToken) {
		throw new Error('Missing token for hiding abuse logs');
	}
	for (let i = 0; i < ids.length; i += 50) {
		const chunk = ids.slice(i, i + 50);
		const hideIdsQuery = Object.fromEntries(chunk.map((id) => [`hideids[${id}]`, '1']));
		const { response: { status, data } } = await api.request.post('/index.php', {
			title: 'Special:滥用日志/hide',
			wpshoworhide: 'hide',
			wpdropdownreason: 'other',
			wpreason: reason,
			wpEditToken,
		}, {
			query: {
				title: 'Special:滥用日志/hide',
				...hideIdsQuery,
			},
			responseType: 'text',
		});

		const $ = load(typeof data === 'string' ? data : '');
		const successMsg = $('.cdx-message--success, .mw-message-box-success, .successbox').text().trim();
		const errorMsg = $('.cdx-message--error, .mw-message-box-error, .errorbox, .error').text().trim();
		if (errorMsg) {
			throw Object.assign(new Error('Failed to hide abuse logs'), { status });
		}
		if (successMsg) {
			logger.success(`滥用日志隐藏：确认 ${c.num(chunk.length)} 条`);
		} else {
			logger.warn(`滥用日志隐藏：未确认 ${c.num(chunk.length)} 条（HTTP ${status}）`);
		}
	}
};

export const hideAbuseLog = async (zhapi: MediaWikiApi, afluser: string): Promise<void> => {
	const maxAttempts = 30;
	for (let attempt = 0; ; attempt++) {
		const result: Array<{ id: number; hidden?: boolean }> = [];
		for await (const data of paginate(zhapi, {
			list: 'abuselog',
			afluser,
			afllimit: 'max',
			aflprop: 'ids|hidden',
		})) {
			if (data?.query?.abuselog) {
				result.push(...data.query.abuselog);
			}
		}
		const ids = result.filter(({ hidden }) => !hidden).map(({ id }) => id);
		if (!ids.length) {
			return;
		}
		if (attempt === maxAttempts) {
			throw new Error(`Could not hide ${ids.length} abuse log(s) after ${maxAttempts} attempts`);
		}
		logger.info(`Retry: ${c.num(attempt)}, ids: ${c.num(ids.length)}`);

		await hideAbuseLogIds(zhapi, ids, '被隐藏的用户');
	}
};
