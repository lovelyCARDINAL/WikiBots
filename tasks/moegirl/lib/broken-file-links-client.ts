import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { createApi } from '#lib/api/createApi.ts';
import { queryWithRetry } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import readData from '#lib/runtime/readData.ts';

export const DETAIL_CONCURRENCY = 3;
export const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
export const REPORT_PAGEID = '555599';
export const SIZE_LIMIT = 500_000;

const lookupFailed = '⚠️ 查询失败（下次运行会重试）';

const RESTORE_PREFIX = 'https://commons.moegirl.org.cn/Special:恢复被删页面/';

export const zhapi = createApi('zh');
export const cmapi = createApi('cm');

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface CacheEntry {
	status: string;
	time: string | null;
}

export function safePost<T = Record<string, unknown>>(
	api: MediaWikiApi,
	params: MwApiParams,
	{ requireQuery = true, label = 'MediaWiki query' }: { requireQuery?: boolean; label?: string } = {},
) {
	return queryWithRetry<T>(api, params, { requireQuery, label });
}

const restoreLink = (title: string): string => `${RESTORE_PREFIX}${encodeURIComponent(title.replaceAll(' ', '_'))}`;
const sysopRestore = (title: string, reason: string): string => `${reason}（[${restoreLink(title)} 恢复]）`;

export async function loadCache(): Promise<Record<string, CacheEntry>> {
	let raw: string;
	try {
		raw = await readData('moegirl/brokenFiles.json');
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
			if (typeof value === 'string' && !value.startsWith('⚠️ 查询失败')) {
				cache[title] = { status: value, time: null };
			} else if (typeof value !== 'string' && typeof value?.status === 'string' && !value.status.startsWith('⚠️ 查询失败')) {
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

async function getDetails(api: MediaWikiApi, title: string): Promise<string> {
	let lecontinue: string | undefined;
	for (let round = 0; round < 5; round++) {
		const { data } = await safePost<{
			query?: { logevents?: Array<{ type: string; params?: { target_title?: string; title?: string } }> };
		}>(api, {
			list: 'logevents',
			leprop: 'type|details',
			ledir: 'older',
			letitle: title,
			lelimit: 'max',
			...lecontinue && { lecontinue },
		}, { requireQuery: false, label: `logevents(${title})` });

		if (!data || data.warnings !== undefined || !Array.isArray(data.query?.logevents)) {
			throw new Error('无法确认文件日志查询结果');
		}
		for (const { type, params } of data.query.logevents) {
			if (type === 'delete') {
				return sysopRestore(title, '被删除');
			}
			if (type === 'move') {
				const target = params?.target_title ?? params?.title;
				return target ? `被移动至[[:${target}]]` : '被移动（目标未知）';
			}
		}
		const nextContinue = data?.continue?.lecontinue;
		if (data.continue === undefined) {
			return '未知';
		}
		if (!nextContinue || nextContinue === lecontinue) {
			throw new Error('文件日志查询分页不完整');
		}
		lecontinue = nextContinue;
	}
	throw new Error('文件日志查询超出分页上限');
}

export async function resolveMissingFiles(titles: string, imgData: Record<string, string>, cache: Record<string, CacheEntry>, api = cmapi): Promise<void> {
	interface MissingCheckPage {
		title: string;
		missing?: boolean | '';
		known?: boolean | '';
	}
	const { data } = await safePost<{
		query?: { pages?: Record<string, MissingCheckPage> };
	}>(api, { prop: 'revisions', titles, rvprop: '' }, { label: `revisions(${titles.length})` });

	if (data?.warnings !== undefined || data?.continue !== undefined) {
		throw new Error('无法确认受损文件查询完整，未更新报告或清理分卷。');
	}
	const missingPages = Object.values(data?.query?.pages ?? {}).filter((page) => page.missing === true || page.missing === '');

	await mapLimit(missingPages, DETAIL_CONCURRENCY, async ({ title, known }) => {
		const isKnown = known !== undefined && known !== false;
		const cached = cache[title]?.status.startsWith('⚠️ 查询失败') ? undefined : cache[title];
		if (!cached) {
			delete cache[title];
		}
		if (cached && cacheUsable(cached)) {
			imgData[title] = cached.status;
			return;
		}
		try {
			const status = isKnown ? sysopRestore(title, '页面丢失') : await getDetails(api, title);
			imgData[title] = status;
			// Titles are deduplicated before this batch; each task owns its cache entry.
			// eslint-disable-next-line require-atomic-updates
			cache[title] = { status, time: new Date().toISOString() };
		} catch (error) {
			imgData[title] = cached?.status ?? lookupFailed;
			console.warn(`  ! ${title} 查询失败，使用兜底值：${error instanceof Error ? error.message : String(error)}`);
		}
	});
}
