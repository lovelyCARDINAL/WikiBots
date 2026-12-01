import { MediaWikiApiError, WikiSaikouError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import { createApi } from '#lib/api/createApi.ts';
import { isRetryableReadError } from '#lib/api/mediaWikiApi.ts';
import { withRetry } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import readData from '#lib/runtime/readData.ts';

export const DETAIL_CONCURRENCY = 3;
export const MAX_RETRIES = 8;
export const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
export const REPORT_PAGEID = '555599';
export const SIZE_LIMIT = 500_000;

const RESTORE_PREFIX = 'https://commons.moegirl.org.cn/Special:恢复被删页面/';

export const zhapi = createApi('zh');
export const cmapi = createApi('cm');

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface CacheEntry {
	status: string;
	time: string | null;
}

class MissingQueryError extends Error {}

/**
 * 统一的 POST 封装：捕获网关纯文本错误、网络抖动、5xx 与可重试 API error，做指数退避。
 */
export function safePost<T = Record<string, unknown>>(
	api: MediaWikiApi,
	params: MwApiParams,
	{ requireQuery = true, retries = MAX_RETRIES, label = '' }: { requireQuery?: boolean; retries?: number; label?: string } = {},
) {
	return withRetry(async () => {
		const res = await api.post<T>(params, { retry: 1, noCache: true });
		if (!res.data || typeof res.data !== 'object' || Array.isArray(res.data)) {
			throw new Error('Invalid MediaWiki query response');
		}
		const errors = WikiSaikouError.extractMediaWikiApiErrors(res.data);
		if (errors.length) {
			throw new MediaWikiApiError(errors, res);
		}
		if (requireQuery && !(res.data as { query?: unknown }).query) {
			throw new MissingQueryError('响应缺少 query 字段');
		}
		return res;
	}, retries + 1, label || 'MediaWiki query', (error) => error instanceof MissingQueryError || isRetryableReadError(error));
}

const restoreLink = (title: string): string => `${RESTORE_PREFIX}${encodeURIComponent(title.replaceAll(' ', '_'))}`;
const sysopRestore = (title: string, reason: string): string => `${reason}（[${restoreLink(title)} 恢复]）`;

export async function loadCache(): Promise<Record<string, CacheEntry>> {
	let raw: string;
	try {
		raw = await readData('brokenFiles.json');
	} catch (error) {
		console.warn(`WARN: 读取本地缓存失败，按空缓存继续：${error instanceof Error ? error.message : String(error)}`);
		return {};
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, string | CacheEntry> | null;
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			throw new Error('Expected an object');
		}
		const cache: Record<string, CacheEntry> = {};
		for (const [title, value] of Object.entries(parsed)) {
			if (typeof value === 'string') {
				cache[title] = { status: value, time: null };
			} else if (typeof value?.status === 'string') {
				cache[title] = { status: value.status, time: typeof value.time === 'string' ? value.time : null };
			}
		}
		return cache;
	} catch {
		console.warn('WARN: brokenFiles.json 不是合法 JSON，按空缓存继续');
		return {};
	}
}

const cacheUsable = (entry?: CacheEntry): boolean => Boolean(
	entry?.status && CACHE_TTL && entry.time && Date.now() - new Date(entry.time).getTime() < CACHE_TTL,
);

async function getDetails(title: string): Promise<string> {
	let lecontinue: string | undefined;
	for (let round = 0; round < 5; round++) {
		const { data } = await safePost<{
			query?: { logevents?: Array<{ type: string; params?: { target_title?: string; title?: string } }> };
		}>(cmapi, {
			list: 'logevents',
			leprop: 'type|details',
			ledir: 'older',
			letitle: title,
			lelimit: 'max',
			...lecontinue && { lecontinue },
		}, { requireQuery: false, label: `logevents(${title})` });

		for (const { type, params } of data?.query?.logevents ?? []) {
			if (type === 'delete') {
				return sysopRestore(title, '被删除');
			}
			if (type === 'move') {
				const target = params?.target_title ?? params?.title;
				return target ? `被移动至[[:${target}]]` : '被移动（目标未知）';
			}
		}
		const nextContinue = data?.continue?.lecontinue;
		if (!nextContinue) {
			break;
		}
		lecontinue = nextContinue;
	}
	return '未知';
}

export async function resolveMissingFiles(titles: string, imgData: Record<string, string>, cache: Record<string, CacheEntry>): Promise<void> {
	interface MissingCheckPage {
		title: string;
		missing?: boolean | '';
		known?: boolean | '';
	}
	const { data } = await safePost<{
		query?: { pages?: Record<string, MissingCheckPage> };
	}>(cmapi, { prop: 'revisions', titles, rvprop: '' }, { label: `revisions(${titles.length})` });

	const missingPages = Object.values(data?.query?.pages ?? {}).filter((page) => page.missing === true || page.missing === '');

	await mapLimit(missingPages, DETAIL_CONCURRENCY, async ({ title, known }) => {
		const isKnown = known !== undefined && known !== false;
		const cached = cache[title];
		if (cacheUsable(cached)) {
			imgData[title] = cached.status;
			return;
		}
		try {
			imgData[title] = isKnown ? sysopRestore(title, '页面丢失') : await getDetails(title);
		} catch (error) {
			imgData[title] = cached?.status ?? '⚠️ 查询失败（下次运行会重试）';
			console.warn(`  ! ${title} 查询失败，使用兜底值：${error instanceof Error ? error.message : String(error)}`);
		}
	});
}
