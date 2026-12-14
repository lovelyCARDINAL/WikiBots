import { load } from 'cheerio';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { WRITE_MAX_ATTEMPTS, isRetryableReadError, isRetryableWriteTransportError } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { withRetry } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import logger, { c } from '#lib/runtime/logger.ts';

const avatarDeletionReason = '被隐藏的用户';

export async function queryLogs(api: MediaWikiApi, leaction: string, leend: string, lestart: string): Promise<string[]> {
	const titles = new Set<string>();
	for await (const data of paginate(api, { list: 'logevents', leprop: 'title', leaction, lestart, leend, lelimit: 'max' })) {
		for (const { title } of data.query?.logevents ?? []) {
			if (typeof title === 'string') {
				titles.add(title);
			}
		}
	}
	return [...titles];
}

export async function queryAvatarDeletionLogs(api: MediaWikiApi, actor: string, leend: string, lestart: string): Promise<number[]> {
	const ids = new Set<number>();
	for await (const data of paginate(api, {
		list: 'logevents', leprop: 'ids|comment', leaction: 'avatar/delete', leuser: actor, lestart, leend, lelimit: 'max',
	})) {
		if (!Array.isArray(data.query?.logevents)) {
			throw new Error('Unconfirmed avatar log query response');
		}
		for (const { logid, comment, suppressed } of data.query.logevents) {
			if (!suppressed && comment === avatarDeletionReason) {
				if (typeof logid !== 'number' || !Number.isSafeInteger(logid) || logid <= 0) {
					throw new Error('Missing avatar deletion log ID');
				}
				ids.add(logid);
			}
		}
	}
	return [...ids];
}

export function assertSuppressedLogIds(
	data: { revisiondelete?: { items?: Array<{ id: number }> } },
	requestedIds: string,
): void {
	const expected = new Set(requestedIds.split('|').map(Number));
	const returned = new Set(data.revisiondelete?.items?.map(({ id }) => id));
	if (returned.size !== expected.size || [...expected].some((id) => !returned.has(id))) {
		throw new Error('Suppression response did not confirm the requested log set');
	}
}

const queryPages = async (zhapi: MediaWikiApi, apprefix: string, apnamespace: string): Promise<string[]> => {
	const user = apprefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const prefixRegex = new RegExp(`^User(?: talk)?:(${user}|${user}/.*)$`);
	const titles: string[] = [];
	for await (const data of paginate(zhapi, { list: 'allpages', apprefix, apnamespace, aplimit: 'max' })) {
		for (const { title } of data.query?.allpages ?? []) {
			if (title && prefixRegex.test(title)) {
				titles.push(title);
			}
		}
	}
	return titles;
};

const deleteUserPage = async (zhapi: MediaWikiApi, title: string): Promise<void> => {
	const { response: { data: htmlString } } = await withRetry(
		() => zhapi.request.get('/index.php', {
			query: { title, action: 'delete' },
			responseType: 'text',
		}),
		10,
		`deleteUserPage:get(${title})`,
		isRetryableReadError,
	);
	const $ = load(htmlString);
	const wpEditToken = $('[name="wpEditToken"]').get(0)?.attribs.value;
	if (!wpEditToken) {
		const { data } = await zhapi.post<{ query?: { pages?: Array<{ missing?: boolean }> } }>({ titles: title });
		if (data.query?.pages?.[0]?.missing === true) {
			return;
		}
		throw new Error(`Missing delete form for ${title}`);
	}
	const wpConfirmationRevId = $('[name="wpConfirmationRevId"]').attr('value');
	const { response: { status, data } } = await withRetry(
		() => zhapi.request.post('/index.php', {
			title,
			action: 'delete',
			wpDeleteReasonList: 'other',
			wpReason: '被隐藏的用户',
			wpSuppress: '1',
			wpConfirmB: '删除页面',
			wpEditToken,
			...wpConfirmationRevId ? { wpConfirmationRevId } : {},
		}, {
			query: { title, action: 'delete' },
			responseType: 'text',
		}),
		WRITE_MAX_ATTEMPTS,
		`deleteUserPage:post(${title})`,
		isRetryableWriteTransportError,
	);
	const resHtml = typeof data === 'string' ? data : '';
	if (!resHtml.includes('<title>操作完成')) {
		const { data: checkData } = await zhapi.post<{
			query?: { pages?: Record<string, { missing?: boolean }> | Array<{ missing?: boolean }> };
		}>({ titles: title });
		if (Object.values(checkData.query?.pages ?? {})[0]?.missing === true) {
			logger.success(`Deleted ${c.page(title)}`);
			return;
		}
		const $res = load(resHtml);
		const pageTitle = $res('title').text().trim();
		const errorMsg = $res('.cdx-message--error, .cdx-message--warning, .mw-message-box-error, .errorbox, .error').text().trim();
		throw new Error(`Failed to confirm deletion of ${title} (HTTP ${status}, title="${pageTitle}"): ${errorMsg || 'unexpected response'}`);
	}
	logger.success(`Deleted ${c.page(title)}`);
};

export const hidePages = async (zhapi: MediaWikiApi, user: string): Promise<void> => {
	const pagelist = await Promise.all([
		queryPages(zhapi, user, '2'),
		queryPages(zhapi, user, '3'),
	]).then((result) => result.flat());

	await mapLimit([...new Set(pagelist)], 3, (title) => deleteUserPage(zhapi, title));
};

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
		const pageTitle = $('title').text().trim();
		const successMsg = $('.cdx-message--success, .mw-message-box-success, .successbox').text().trim();
		const errorMsg = $('.cdx-message--error, .mw-message-box-error, .errorbox, .error').text().trim();
		if (errorMsg) {
			throw new Error(`Failed to hide ${chunk.length} abuse log(s) (HTTP ${status}, title="${pageTitle}"): ${errorMsg}`);
		}
		if (successMsg) {
			logger.success(`Hid ${c.num(chunk.length)} abuse log(s) [${chunk.map((id) => c.id(id)).join(', ')}]: ${successMsg}`);
		} else {
			logger.warn(`Unexpected response hiding [${chunk.map((id) => c.id(id)).join(', ')}] (HTTP ${status}, title="${pageTitle}"): no success message`);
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
			throw new Error(`Could not hide ${ids.length} abuse log(s) for ${afluser} after ${maxAttempts} attempts`);
		}
		logger.info(`Retry: ${c.num(attempt)}, ids: ${c.num(ids.length)}`);

		await hideAbuseLogIds(zhapi, ids, '被隐藏的用户');
	}
};

export const deleteAvatar = async (cmapi: MediaWikiApi, username: string): Promise<void> => {
	try {
		await cmapi.post({
			action: 'avatardelete',
			username,
			reason: avatarDeletionReason,
		}, { retry: 50 });
	} catch (error) {
		if (MediaWikiApiError.is(error) && error.errors.every(({ code }) => code === 'viewavatar-noavatar')) {
			return;
		}
		throw error;
	}
};
