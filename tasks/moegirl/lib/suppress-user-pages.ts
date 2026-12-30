import { load } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import { WRITE_MAX_ATTEMPTS, isRetryableReadError, isRetryableWriteTransportError } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { withRetry } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';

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
		'deleteUserPage:get',
		isRetryableReadError,
	);
	const $ = load(htmlString);
	const wpEditToken = $('[name="wpEditToken"]').get(0)?.attribs.value;
	if (!wpEditToken) {
		const { data } = await zhapi.post<{ query?: { pages?: Array<{ missing?: boolean }> } }>({ titles: title });
		if (data.query?.pages?.[0]?.missing === true) {
			return;
		}
		throw new Error('Missing delete form');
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
		'deleteUserPage:post',
		isRetryableWriteTransportError,
	);
	const resHtml = typeof data === 'string' ? data : '';
	if (!resHtml.includes('<title>操作完成')) {
		const { data: checkData } = await zhapi.post<{
			query?: { pages?: Record<string, { missing?: boolean }> | Array<{ missing?: boolean }> };
		}>({ titles: title });
		if (Object.values(checkData.query?.pages ?? {})[0]?.missing === true) {
			return;
		}
		throw Object.assign(new Error('Failed to confirm page suppression'), { status });
	}
};

export const hidePages = async (zhapi: MediaWikiApi, user: string): Promise<void> => {
	const pagelist = await Promise.all([
		queryPages(zhapi, user, '2'),
		queryPages(zhapi, user, '3'),
	]).then((result) => result.flat());

	await mapLimit([...new Set(pagelist)], 3, (title) => deleteUserPage(zhapi, title));
};
