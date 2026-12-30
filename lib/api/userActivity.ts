import type { MediaWikiApi } from 'wiki-saikou';
import type { MwQueryResponse } from '#lib/types/mediawiki.d.ts';

export async function isInactiveSince(api: MediaWikiApi, user: string, cutoff: string): Promise<boolean> {
	const { data } = await api.post<MwQueryResponse<{
		usercontribs?: unknown[];
	}>>({
		list: 'usercontribs',
		ucuser: user,
		ucnamespace: '*',
		uclimit: '1',
		ucend: cutoff,
	}, {
		retry: 15,
	});
	return !(data?.query?.usercontribs ?? []).length;
}
