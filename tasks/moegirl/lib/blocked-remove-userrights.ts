import type { MediaWikiApi } from 'wiki-saikou';

const permanent = (expiry: string | undefined) => expiry === 'infinite' || expiry === 'infinity';

interface Candidate {
	userid: number;
	name: string;
}

interface Continuation {
	continue: string;
	[key: string]: string;
}

export async function findBlockedRightsCandidates(api: Pick<MediaWikiApi, 'post'>): Promise<Candidate[]> {
	const candidates = new Map<number, Candidate>();
	let continuation: Continuation | undefined;
	do {
		const { data } = await api.post<{
			continue?: Continuation;
			query: { allusers: Array<Candidate & { blockexpiry?: string }> };
		}>({
			list: 'allusers',
			augroup: 'manually-confirmed|extendedconfirmed',
			auprop: 'blockinfo',
			aulimit: 'max',
			...continuation,
		}, { retry: 15 });
		for (const { userid, name, blockexpiry } of data.query.allusers) {
			if (Number.isSafeInteger(userid) && userid > 0 && name && permanent(blockexpiry)) {
				candidates.set(userid, { userid, name });
			}
		}
		continuation = data.continue;
	} while (continuation);
	return [...candidates.values()];
}

export async function hasOldSitewideBlock(api: Pick<MediaWikiApi, 'post'>, candidate: Candidate, cutoff: number): Promise<boolean> {
	let continuation: Continuation | undefined;
	do {
		// allusers can describe a composite block. Check each active database block
		// independently so duration and scope must come from the very same block.
		const { data } = await api.post<{
			continue?: Continuation;
			query: { blocks: Array<{ userid?: number; expiry?: string; partial?: boolean; timestamp?: string }> };
		}>({
			list: 'blocks',
			bkusers: candidate.name,
			bkprop: 'userid|expiry|flags|timestamp',
			bklimit: 'max',
			formatversion: 2,
			...continuation,
		}, { retry: 15 });
		if (data.query.blocks.some(({ userid, expiry, partial, timestamp }) => userid === candidate.userid && partial === false && permanent(expiry)
			&& timestamp !== undefined && Date.parse(timestamp) < cutoff)) {
			return true;
		}
		continuation = data.continue;
	} while (continuation);
	return false;
}
