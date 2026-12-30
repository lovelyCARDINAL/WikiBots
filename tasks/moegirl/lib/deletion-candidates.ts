import type { MediaWikiApi } from 'wiki-saikou';
import mapLimit from '#lib/runtime/concurrency.ts';
import { checkDeletionAuthors, isCurrentDeletionRevision } from '#lib/wiki/deletionEvidence.ts';

type CandidateHandler = (api: MediaWikiApi, pageid: number) => Promise<void>;

/** Revalidate the live revision before deleting; unknown or stale evidence never permits a write. */
export async function processDeletionCandidates(
	api: MediaWikiApi,
	pages: Array<{ pageid: number }>,
	namespace: number,
	maintainers: ReadonlySet<string>,
	handlers: { delete: CandidateHandler; reject: CandidateHandler },
): Promise<void> {
	await mapLimit(pages, 5, async ({ pageid }) => {
		const result = await checkDeletionAuthors(api, pageid, namespace, maintainers);
		if (result.status === 'eligible' && await isCurrentDeletionRevision(api, pageid, namespace, result.title, result.revid)) {
			await handlers.delete(api, pageid);
		} else if (result.status === 'ineligible') {
			await handlers.reject(api, pageid);
		}
	});
}
