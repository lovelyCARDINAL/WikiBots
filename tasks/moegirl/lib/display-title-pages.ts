import { MediaWikiApiError, type MediaWikiApi, type MwApiParams } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { logProtectedRead } from '#lib/runtime/wikiWriteSummary.ts';

interface DisplayTitlePage {
	pageid: number;
	title: string;
	revisions?: Array<{ content?: string }>;
}

const TEMPLATE = 'Template:标题替换';
const BATCH_SIZE = 50;
const REVISION_QUERY = { prop: 'revisions', rvprop: 'content', rvsection: '0' };

function isPageReadDenied(error: unknown): error is MediaWikiApiError {
	return MediaWikiApiError.is(error) && error.errors.length > 0
		&& error.errors.every(({ code }) => code === 'accessdenied');
}

/** Keep the generator fast path; isolate a denied page only if it aborts the query. */
export async function* fetchDisplayTitlePages(api: MediaWikiApi): AsyncGenerator<DisplayTitlePage> {
	const seen = new Set<number>();
	const warned = new Set<string>();
	const warn = (error: MediaWikiApiError, pageid?: number): void => {
		for (const { text } of error.errors) {
			const target = pageid === undefined ? '读取标题替换条目' : `pageid=${pageid}`;
			const reason = text || 'API 未提供拒绝详情';
			const key = text || target;
			if (!warned.has(key)) {
				warned.add(key);
				logProtectedRead(target, 'accessdenied', reason);
			}
		}
	};

	async function* read(params: MwApiParams): AsyncGenerator<DisplayTitlePage> {
		for await (const { query } of paginate<{ query?: { pages?: Record<string, DisplayTitlePage> | DisplayTitlePage[] } }>(api, {
			...REVISION_QUERY,
			...params,
		})) {
			for (const page of Object.values(query?.pages ?? {})) {
				if (typeof page.revisions?.[0]?.content === 'string' && !seen.has(page.pageid)) {
					seen.add(page.pageid);
					yield page;
				}
			}
		}
	}

	try {
		yield* read({
			generator: 'embeddedin',
			geititle: TEMPLATE,
			geinamespace: '0',
			geifilterredir: 'nonredirects',
			geilimit: '500',
		});
		return;
	} catch (error) {
		if (!isPageReadDenied(error)) {
			throw error;
		}
		warn(error);
	}

	async function* readBatch(ids: number[]): AsyncGenerator<DisplayTitlePage> {
		try {
			yield* read({ pageids: ids.join('|') });
		} catch (error) {
			if (!isPageReadDenied(error)) {
				throw error;
			}
			warn(error, ids.length === 1 ? ids[0] : undefined);
			if (ids.length > 1) {
				const remaining = ids.filter((id) => !seen.has(id));
				const mid = Math.ceil(remaining.length / 2);
				if (mid > 0) {
					yield* readBatch(remaining.slice(0, mid));
				}
				if (mid < remaining.length) {
					yield* readBatch(remaining.slice(mid));
				}
			}
		}
	}

	const queued = new Set<number>();
	for await (const { query } of paginate(api, {
		list: 'embeddedin',
		eititle: TEMPLATE,
		einamespace: '0',
		eifilterredir: 'nonredirects',
		eilimit: '500',
	})) {
		const ids: number[] = [];
		for (const { pageid } of query?.embeddedin ?? []) {
			if (typeof pageid === 'number' && !seen.has(pageid) && !queued.has(pageid)) {
				queued.add(pageid);
				ids.push(pageid);
			}
		}
		for (let start = 0; start < ids.length; start += BATCH_SIZE) {
			yield* readBatch(ids.slice(start, start + BATCH_SIZE));
		}
	}
}
