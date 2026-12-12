import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';

interface RevisionPage {
	title: string;
	missing?: boolean;
	revisions?: Array<{ timestamp?: string; content: string }>;
}

interface RevisionQuery {
	query?: { normalized?: Array<{ from: string; to: string }>; pages?: RevisionPage[] };
}

/** Read revisions without exceeding the API's title limit or dropping continued results. */
export async function fetchInterfaceMessagePages(
	api: MediaWikiApi,
	titles: string[],
	rvprop: 'timestamp|content' | 'content',
): Promise<Map<string, RevisionPage>> {
	const uniqueTitles = [...new Set(titles)];
	const pages = new Map<string, RevisionPage>();
	const aliases = new Map<string, string>();
	for (let i = 0; i < uniqueTitles.length; i += REVISION_CONTENT_BATCH_SIZE) {
		const batch = uniqueTitles.slice(i, i + REVISION_CONTENT_BATCH_SIZE);
		for await (const { query } of paginate<RevisionQuery>(api, {
			prop: 'revisions',
			titles: batch,
			rvprop,
		}, { retry: 15 })) {
			for (const { from, to } of query?.normalized ?? []) {
				aliases.set(from, to);
			}
			for (const page of query?.pages ?? []) {
				// A continued response can repeat metadata without the revision payload.
				if (page.revisions?.length || !pages.has(page.title)) {
					pages.set(page.title, page);
				}
			}
		}
	}
	for (const [from, to] of aliases) {
		const page = pages.get(to);
		if (page) {
			pages.set(from, page);
		}
	}
	return pages;
}
