import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';

interface TransclusionPage {
	title: string;
	ns?: number;
	touched?: string;
	missing?: boolean;
}

export async function* queryTemplateTransclusions(
	api: MediaWikiApi,
	templateTitles: Iterable<string>,
	{ namespace, nonRedirects, includeInfo }: { namespace?: number; nonRedirects?: boolean; includeInfo?: boolean } = {},
): AsyncGenerator<TransclusionPage> {
	for (const titles of splitAndJoin([...new Set(templateTitles)], 50)) {
		for await (const data of paginate<{
			query?: { pages?: Record<string, TransclusionPage> | TransclusionPage[] };
		}>(api, {
			action: 'query',
			generator: 'transcludedin',
			titles,
			gtilimit: 'max',
			...namespace === undefined ? {} : { gtinamespace: String(namespace) },
			...nonRedirects ? { gtishow: '!redirect' } : {},
			...includeInfo ? { prop: 'info' } : {},
		})) {
			for (const page of Object.values(data.query?.pages ?? {})) {
				// The transclusion table can retain an earlier namespace after a page move.
				if (page.title && !page.missing && (namespace === undefined || page.ns === namespace)) {
					yield page;
				}
			}
		}
	}
}
