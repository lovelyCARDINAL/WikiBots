import type { MediaWikiApi } from 'wiki-saikou';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';

interface DisplayTitlePage {
	pageid: number;
	title: string;
	revisions?: Array<{ content?: string }>;
}

export async function* fetchDisplayTitlePages(api: MediaWikiApi): AsyncGenerator<DisplayTitlePage> {
	const seen = new Set<number>();
	for await (const { query } of paginateReadableRevisions<{ query?: { pages?: Record<string, DisplayTitlePage> | DisplayTitlePage[] } }>(api, {
		prop: 'revisions',
		rvprop: 'content',
		rvsection: '0',
		generator: 'embeddedin',
		geititle: 'Template:标题替换',
		geinamespace: '0',
		geifilterredir: 'nonredirects',
		geilimit: '500',
	})) {
		for (const page of Object.values(query?.pages ?? {})) {
			if (typeof page.revisions?.[0]?.content === 'string' && !seen.has(page.pageid)) {
				seen.add(page.pageid);
				yield page;
			}
		}
	}
}
