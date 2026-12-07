import type { MediaWikiApi } from 'wiki-saikou';
import { fetchReadableRevisionPages } from '#lib/api/readableRevisions.ts';

export interface EmbeddedPage {
	title: string;
	revisions: Array<{ content: string }>;
}

/**
 * Collect all mainspace pages embedding the given template with their wikitext content.
 */
export async function collectEmbeddedPages(api: MediaWikiApi, geititle: string): Promise<EmbeddedPage[]> {
	const pages = await fetchReadableRevisionPages<EmbeddedPage>(api, {
		prop: 'revisions',
		generator: 'embeddedin',
		rvprop: 'content',
		geititle,
		geinamespace: '0',
		geilimit: '500',
	}, { retry: 15 });
	return pages.filter((page) => page.revisions);
}
