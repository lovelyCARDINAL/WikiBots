import type { MediaWikiApi, MwApiParams, MwApiResponse } from 'wiki-saikou';
import { logProtectedRead } from '#lib/runtime/wikiWriteSummary.ts';
import { BotMediaWikiApi, READ_MAX_ATTEMPTS, isRetryableReadError } from './mediaWikiApi.ts';
import { isRevisionContentQuery, isSinglePageAccessDenial } from './pageReadProtection.ts';
import paginate from './paginate.ts';

const generatorPrefixes = new Map([
	['embeddedin', 'gei'], ['categorymembers', 'gcm'], ['allimages', 'gai'], ['transcludedin', 'gti'],
]);
const STANDARD_BATCH_SIZE = 50;
const HIGH_BATCH_SIZE = 500;
const revisionBatchSizes = new WeakMap<MediaWikiApi, Promise<number>>();
type PostOptions = Parameters<MediaWikiApi['post']>[1];
interface Page {
	pageid?: number;
	title?: string;
}
type QueryPages = { query?: { pages?: Record<string, Page> | Page[] } };

/** Use the high title/page ID limit only when the authenticated API session grants it. */
export function getRevisionContentBatchSize(api: MediaWikiApi, targetCount: number): Promise<number> {
	if (targetCount <= STANDARD_BATCH_SIZE) {
		return Promise.resolve(STANDARD_BATCH_SIZE);
	}
	let size = revisionBatchSizes.get(api);
	if (!size) {
		size = api.post<{ query?: { userinfo?: { rights?: string[] } } }>({
			action: 'query', meta: 'userinfo', uiprop: 'rights',
		}, { retry: READ_MAX_ATTEMPTS }).then(({ data }) => {
			const rights = data?.query?.userinfo?.rights;
			return Array.isArray(rights) && rights.includes('apihighlimits') ? HIGH_BATCH_SIZE : STANDARD_BATCH_SIZE;
		}).catch((error: unknown) => {
			revisionBatchSizes.delete(api);
			if (isRetryableReadError(error)) {
				console.warn('Unable to confirm elevated revision read limits; using the standard batch size for this read.');
				return STANDARD_BATCH_SIZE;
			}
			throw error;
		});
		revisionBatchSizes.set(api, size);
	}
	return size;
}

function ids(value: MwApiParams[string]): string[] {
	return (Array.isArray(value) ? value : String(value ?? '').split('|')).filter(Boolean);
}

/**
 * Skip unavailable independent entries, not prerequisite reads. Only Moegirl's
 * API opts in; normal requests use exactly the original pagination.
 */
export async function* paginateReadableRevisions<T extends QueryPages>(
	api: MediaWikiApi,
	params: MwApiParams,
	options?: PostOptions,
	onRestrictedPageId?: (pageid: number) => void,
): AsyncGenerator<MwApiResponse<T>> {
	const prefix = generatorPrefixes.get(String(params.generator ?? ''));
	const key = params.pageids === undefined ? 'titles' : 'pageids';
	const targets = ids(params[key]);
	if (!(api instanceof BotMediaWikiApi && api.skipRestrictedPageReads) || !isRevisionContentQuery(params)
		|| (params.generator === undefined ? !targets.length : !prefix)) {
		yield* paginate<T>(api, params, options);
		return;
	}
	const warned = new Set<string>();
	const warn = (error: unknown, target: string, pageSpecific = false): boolean => {
		if (!isSinglePageAccessDenial(error)) {
			return false;
		}
		for (const { text } of error.errors) {
			const reason = text || 'API 未提供拒绝详情';
			const key = pageSpecific ? `${target}: ${reason}` : text || target;
			if (!warned.has(key)) {
				warned.add(key);
				logProtectedRead(target, 'accessdenied', reason);
			}
		}
		return true;
	};

	async function* readBatch(query: MwApiParams, selector: 'titles' | 'pageids', batch: string[]): AsyncGenerator<MwApiResponse<T>> {
		try {
			// Buffer one explicit batch so a refusal mid-pagination cannot
			// publish half of it and then emit the same properties twice.
			yield* await Array.fromAsync(paginate<T>(api, { ...query, [selector]: batch.join('|') }, options));
		} catch (error) {
			if (!warn(error, batch.length === 1 ? `${selector}=${batch[0]}` : '批量读取页面', batch.length === 1)) {
				throw error;
			}
			if (batch.length > 1) {
				const middle = Math.ceil(batch.length / 2);
				yield* readBatch(query, selector, batch.slice(0, middle));
				yield* readBatch(query, selector, batch.slice(middle));
			} else if (selector === 'pageids') {
				onRestrictedPageId?.(Number(batch[0]));
			}
		}
	}

	if (!prefix) {
		yield* readBatch(params, key, targets);
		return;
	}

	const completed = new Set<number>();
	try {
		let partial: Array<MwApiResponse<T>> = [];
		for await (const data of paginate<T>(api, params, options)) {
			partial.push(data);
			// A generator page may have category/revision continuation within the same batch.
			if (!data.continue || Object.hasOwn(data, 'batchcomplete')
				|| Object.keys(data.continue).every((token) => token === 'continue' || token === `${prefix}continue`)) {
				for (const response of partial) {
					for (const { pageid } of Object.values(response.query?.pages ?? {})) {
						if (typeof pageid === 'number') {
							completed.add(pageid);
						}
					}
					yield response;
				}
				partial = [];
			}
		}
		return;
	} catch (error) {
		if (!warn(error, String(params.generator))) {
			throw error;
		}
	}

	// Enumerate page IDs without reading their revisions, then issue ordinary
	// revision queries for the remaining independent pages.
	const entries = Object.entries(params);
	const metadata = Object.fromEntries(entries.filter(([name]) => name === 'generator' || name.startsWith(prefix) || name === 'titles' || name === 'pageids' || name === 'formatversion'));
	const properties = Object.fromEntries(entries.filter(([name]) => name !== 'generator' && !name.startsWith(prefix) && name !== 'titles' && name !== 'pageids'));
	for await (const { query } of paginate<QueryPages>(api, { ...metadata, prop: 'info' }, options)) {
		const pending: string[] = [];
		for (const { pageid } of Object.values(query?.pages ?? {})) {
			if (typeof pageid === 'number' && pageid > 0 && !completed.has(pageid)) {
				completed.add(pageid);
				pending.push(String(pageid));
			}
		}
		const batchSize = await getRevisionContentBatchSize(api, pending.length);
		for (let i = 0; i < pending.length; i += batchSize) {
			yield* readBatch(properties, 'pageids', pending.slice(i, i + batchSize));
		}
	}
}

/** Collect bounded page batches for callers that operate on each target independently. */
export async function fetchReadableRevisionPages<T extends Page>(
	api: MediaWikiApi,
	params: MwApiParams,
	options?: PostOptions,
	onRestrictedPageId?: (pageid: number) => void,
): Promise<T[]> {
	const pages: T[] = [];
	for await (const { query } of paginateReadableRevisions<{ query?: { pages?: Record<string, T> | T[] } }>(api, params, options, onRestrictedPageId)) {
		pages.push(...Object.values(query?.pages ?? {}));
	}
	return pages;
}
