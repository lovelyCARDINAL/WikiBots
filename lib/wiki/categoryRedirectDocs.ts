import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { fetchReadableRevisionPages, REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { CategoryRedirectMember } from './categoryRedirectEdits.ts';

const DOC_NAMESPACES = new Set([10, 828]);
const DOC_SUFFIX = '/doc';

function isCategoryRedirectDoc(ns?: number, title?: string): boolean {
	return ns !== undefined && DOC_NAMESPACES.has(ns) && Boolean(title?.endsWith(DOC_SUFFIX));
}

async function readTranscludedDocTitles(api: MediaWikiApi, members: readonly CategoryRedirectMember[]): Promise<Set<string>> {
	const candidates = members.flatMap(({ pageid, ns, title }) => ns !== undefined && DOC_NAMESPACES.has(ns) && title && !title.endsWith(DOC_SUFFIX)
		? [{ pageid, doc: title + DOC_SUFFIX }]
		: []);
	const docs = new Set<string>();
	for (let i = 0; i < candidates.length; i += REVISION_CONTENT_BATCH_SIZE) {
		const batch = new Map(candidates.slice(i, i + REVISION_CONTENT_BATCH_SIZE).map(({ pageid, doc }) => [pageid, doc]));
		for await (const data of paginate<{ query?: { pages?: Array<{ pageid: number; templates?: Array<{ title: string }> }> } }>(
			api,
			{
				action: 'query',
				pageids: [...batch.keys()].join('|'),
				prop: 'templates',
				tltemplates: [...batch.values()],
				tllimit: 'max',
				formatversion: 2,
			},
			{ retry: 50 },
		)) {
			if (data.warnings || !Array.isArray(data.query?.pages)) {
				throw new Error('未能完整核对分类成员的文档转嵌');
			}
			for (const { pageid, templates } of data.query.pages) {
				const doc = batch.get(pageid);
				if (doc && templates?.some(({ title }) => title === doc)) {
					docs.add(doc);
				}
			}
		}
	}
	return docs;
}

/** Look up only a member's own /doc, and only if the wiki records a transclusion. */
export async function addCategoryRedirectDocs(
	api: MediaWikiApi,
	members: readonly CategoryRedirectMember[],
): Promise<CategoryRedirectMember[]> {
	const docs = await readTranscludedDocTitles(api, members);
	const direct = new Map(members.map((member) => [member.pageid, member]));
	const transcluded = new Map<number, CategoryRedirectMember>();
	const directTitles = new Set<string>();
	for (const member of direct.values()) {
		const { title, ns, pageid } = member;
		if (title) {
			directTitles.add(title);
			if (docs.has(title) && isCategoryRedirectDoc(ns, title)) {
				// The scopes can overlap. Removing a duplicate in one can remove the only
				// link visible in the other, so rewrite in place when both scopes are active.
				direct.set(pageid, { ...member, keepCategoryLinks: true });
				transcluded.set(pageid, { ...member, transcludedDoc: true, keepCategoryLinks: true });
			}
		}
	}
	for (const titles of splitAndJoin([...docs].filter((title) => !directTitles.has(title)), REVISION_CONTENT_BATCH_SIZE)) {
		for (const doc of await fetchReadableRevisionPages<CategoryRedirectMember>(api, {
			action: 'query',
			titles,
			prop: 'revisions',
			rvprop: 'ids|content|contentmodel',
			rvslots: 'main',
		}, { retry: 50 })) {
			if (doc.pageid > 0 && doc.title && docs.has(doc.title) && isCategoryRedirectDoc(doc.ns, doc.title)) {
				transcluded.set(doc.pageid, { ...doc, transcludedDoc: true });
			}
		}
	}
	return [...direct.values(), ...transcluded.values()];
}
