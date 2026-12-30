import type { MediaWikiApi, MwApiParams, MwApiResponse } from 'wiki-saikou';
import { logProtectedRead } from '#lib/runtime/wikiWriteSummary.ts';
import { BotMediaWikiApi } from './mediaWikiApi.ts';
import { isRevisionContentQuery, isSinglePageAccessDenial } from './pageReadProtection.ts';
import paginate from './paginate.ts';

const generatorPrefixes = new Map([
	['embeddedin', 'gei'], ['categorymembers', 'gcm'], ['allimages', 'gai'], ['transcludedin', 'gti'],
]);
export const REVISION_CONTENT_BATCH_SIZE = 500;
type PostOptions = Parameters<MediaWikiApi['post']>[1];
interface Page {
	pageid?: number;
	title?: string;
}
type QueryPages = { query?: { pages?: Record<string, Page> | Page[] } };

function ids(value: MwApiParams[string]): string[] {
	return (Array.isArray(value) ? value : String(value ?? '').split('|')).filter(Boolean);
}

function completesGeneratorBatch(data: MwApiResponse<QueryPages>, prefix: string): boolean {
	return !data.continue || Object.hasOwn(data, 'batchcomplete')
		|| Object.keys(data.continue).every((token) => token === 'continue' || token === `${prefix}continue`);
}

function generatorQueryParams(params: MwApiParams, prefix: string): { metadata: MwApiParams; properties: MwApiParams } {
	const isSelector = (name: string) => name === 'generator' || name.startsWith(prefix) || name === 'titles' || name === 'pageids';
	const entries = Object.entries(params);
	return {
		metadata: Object.fromEntries(entries.filter(([name]) => isSelector(name) || name === 'formatversion')),
		properties: Object.fromEntries(entries.filter(([name]) => !isSelector(name))),
	};
}

type WarnRestricted = (error: unknown, target: string, pageSpecific?: boolean) => boolean;
type BatchReader<T extends QueryPages> = (query: MwApiParams, selector: 'titles' | 'pageids', batch: string[]) => AsyncGenerator<MwApiResponse<T>>;

function createRestrictedWarning(): WarnRestricted {
	const warned = new Set<string>();
	return (error: unknown, target: string, pageSpecific = false): boolean => {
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

}

function createBatchReader<T extends QueryPages>(
	api: MediaWikiApi,
	options: PostOptions,
	warn: WarnRestricted,
	onRestrictedPageId?: (pageid: number) => void,
): BatchReader<T> {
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

	return readBatch;
}

function responsePageIds(response: MwApiResponse<QueryPages>): number[] {
	return Object.values(response.query?.pages ?? {}).map(({ pageid }) => pageid).filter((id): id is number => typeof id === 'number');
}

async function* readRemainingGeneratorPages<T extends QueryPages>(
	api: MediaWikiApi,
	params: MwApiParams,
	prefix: string,
	{ options, completed, readBatch }: { options: PostOptions; completed: Set<number>; readBatch: BatchReader<T> },
): AsyncGenerator<MwApiResponse<T>> {
	// Enumerate page IDs without reading their revisions, then issue ordinary
	// revision queries for the remaining independent pages.
	const { metadata, properties } = generatorQueryParams(params, prefix);
	for await (const { query } of paginate<QueryPages>(api, { ...metadata, prop: 'info' }, options)) {
		const pending: string[] = [];
		for (const { pageid } of Object.values(query?.pages ?? {})) {
			if (typeof pageid === 'number' && pageid > 0 && !completed.has(pageid)) {
				completed.add(pageid);
				pending.push(String(pageid));
			}
		}
		for (let i = 0; i < pending.length; i += REVISION_CONTENT_BATCH_SIZE) {
			yield* readBatch(properties, 'pageids', pending.slice(i, i + REVISION_CONTENT_BATCH_SIZE));
		}
	}
}

async function* readGenerator<T extends QueryPages>(
	api: MediaWikiApi,
	params: MwApiParams,
	prefix: string,
	{ options, warn, readBatch }: { options: PostOptions; warn: WarnRestricted; readBatch: BatchReader<T> },
): AsyncGenerator<MwApiResponse<T>> {
	const completed = new Set<number>();
	try {
		let partial: Array<MwApiResponse<T>> = [];
		for await (const data of paginate<T>(api, params, options)) {
			partial.push(data);
			// A generator page may have category/revision continuation within the same batch.
			if (completesGeneratorBatch(data, prefix)) {
				for (const response of partial) {
					for (const pageId of responsePageIds(response)) {
						completed.add(pageId);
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

	yield* readRemainingGeneratorPages(api, params, prefix, { options, completed, readBatch });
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
	const warn = createRestrictedWarning();
	const readBatch = createBatchReader<T>(api, options, warn, onRestrictedPageId);
	if (!prefix) {
		yield* readBatch(params, key, targets);
		return;
	}
	yield* readGenerator(api, params, prefix, { options, warn, readBatch });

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
