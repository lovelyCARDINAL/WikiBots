import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';

interface Revision {
	revid: number;
	parentid: number;
	user?: string;
	userid?: number;
	userhidden?: boolean;
	texthidden?: boolean;
	content?: string;
	slots?: { main?: { content?: string; texthidden?: boolean } };
}

interface Page {
	pageid: number;
	ns: number;
	title: string;
	lastrevid?: number;
	missing?: boolean;
	revisions?: Revision[];
	contentmodel?: string;
}

type PageQuery = { warnings?: unknown; query?: { pages?: Page[] } };

function readPage(data: PageQuery, pageid: number, ns: number): Page | undefined {
	const pages = data.query?.pages;
	const page = pages?.[0];
	return pages?.length === 1 && page && !page.missing && page.pageid === pageid && page.ns === ns && page.title
		? page : undefined;
}

async function readCurrentPage(api: MediaWikiApi, pageid: number, ns: number): Promise<Page | undefined> {
	const { data } = await api.post<PageQuery>({ action: 'query', prop: 'info', pageids: pageid }, { retry: 15 });
	return data && !data.errors?.length && !data.error ? readPage(data, pageid, ns) : undefined;
}

function validRevision(revision: Revision): boolean {
	return Number.isSafeInteger(revision?.revid) && revision.revid > 0
		&& Number.isSafeInteger(revision.parentid) && revision.parentid >= 0
		&& revision.parentid < revision.revid && !revision.userhidden && Boolean(revision.user);
}

export function userPageOwner(title: string): string | undefined {
	return /^(?:User|用户|用戶):([^/]+)/.exec(title)?.[1];
}

export type DeletionEligibility = { status: 'eligible'; title: string; revid: number }
	| { status: 'ineligible' | 'unknown' };

export async function checkDeletionAuthors(
	api: MediaWikiApi,
	pageid: number,
	ns: number,
	maintainers: ReadonlySet<string>,
): Promise<DeletionEligibility> {
	let latest = 0;
	let title = '';
	let owner: string | undefined;
	for await (const data of paginate<PageQuery>(api, {
		action: 'query', prop: 'revisions', pageids: pageid, rvprop: 'ids|user', rvlimit: 'max', rvdir: 'newer',
	}, { retry: 15 })) {
		const page = readPage(data, pageid, ns);
		if (data.error || data.errors?.length || data.warnings || !page || title && title !== page.title) {
			return { status: 'unknown' };
		}
		({ title } = page);
		if (!page.revisions?.length) {
			return { status: 'ineligible' };
		}
		for (const revision of page.revisions) {
			if (!validRevision(revision) || revision.parentid !== latest) {
				return { status: 'ineligible' };
			}
			const user = revision.user!;
			if (latest === 0) {
				owner = ns === 2 ? userPageOwner(title) : user;
				if (!owner) {
					return { status: 'unknown' };
				}
				if (owner !== user) {
					return { status: 'ineligible' };
				}
			} else if (user !== owner && !maintainers.has(user)) {
				return { status: 'ineligible' };
			}
			latest = revision.revid;
		}
	}
	return latest ? { status: 'eligible', title, revid: latest } : { status: 'unknown' };
}

export async function isCurrentDeletionRevision(
	api: MediaWikiApi, pageid: number, ns: number, title: string, revid: number,
): Promise<boolean> {
	const page = await readCurrentPage(api, pageid, ns);
	return page?.lastrevid === revid && page.title === title;
}

/** A distinct string identifies one direct nomination; undefined means ambiguous. */
type FindNomination = (source: string) => string | null | undefined;

export async function checkOwnerNomination(
	api: MediaWikiApi, pageid: number, findNomination: FindNomination,
): Promise<{ title: string; revid: number } | undefined> {
	const { data } = await api.post<PageQuery>({
		action: 'query', prop: 'info|revisions', pageids: pageid, rvprop: 'ids|user|userid|content', rvlimit: 1,
	}, { retry: 15 });
	if (!data || data.error || data.errors?.length || data.warnings) {
		return undefined;
	}
	const current = readPage(data, pageid, 2);
	const revision = current?.revisions?.[0];
	if (current?.contentmodel !== 'wikitext' || current.revisions?.length !== 1 || !revision
		|| !Number.isSafeInteger(revision.revid) || revision.revid <= 0 || revision.revid !== current.lastrevid) {
		return undefined;
	}
	const owner = userPageOwner(current.title);
	const source = revision.slots?.main?.content ?? revision.content;
	if (!owner || revision.userhidden || revision.user !== owner || !revision.userid || revision.userid <= 0
		|| revision.texthidden || revision.slots?.main?.texthidden || typeof source !== 'string') {
		return undefined;
	}
	const marker = findNomination(source);
	return typeof marker === 'string' ? { title: current.title, revid: revision.revid } : undefined;
}
