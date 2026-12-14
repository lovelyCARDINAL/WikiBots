
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwAllUser, MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import { deletePageById, removeDeletionTemplate } from '#lib/wiki/deletePage.ts';
import { checkDeletionAuthors, isCurrentDeletionRevision } from '#lib/wiki/deletionEvidence.ts';

async function pageDelete(api: MediaWikiApi, pageid: number) {
	await deletePageById(api, pageid, '自动删除悬挂{{[[Template:ns2d|ns2d]]}}的用户页面');
}

async function cannotDelete(api: MediaWikiApi, pageid: number) {
	await removeDeletionTemplate(
		api,
		pageid,
		/(?:<noinclude>\s*)?{{\s*(?:T:|模板:|[样樣]板:|Template:)?\s*ns2d\s*}}(?:\s*<\/noinclude>)?/gi,
	);
}

await runTask('Clean/userpageDelete', async () => {
	const api = await createAndLogin('zh', 'abot');

	const maintainlist = new Set<string>();
	for await (const data of paginate<MwQueryResponse<{ allusers?: MwAllUser[] }>>(api, {
		list: 'allusers',
		augroup: ['sysop', 'bot', 'patroller', 'staff'],
		aulimit: 'max',
	}, { retry: 15 })) {
		if (data.error || data.errors?.length || !data.query?.allusers) {
			throw new Error('Could not read deletion allowlist');
		}
		for (const { name } of data.query.allusers) {
			maintainlist.add(name);
		}
	}

	const { data } = await api.post<MwQueryResponse<{
		pages?: Array<{ transcludedin?: Array<{ title: string; pageid: number }> }>;
	}>>({
		prop: 'transcludedin',
		titles: 'Template:Ns2d',
		tiprop: 'pageid|title',
		tinamespace: '2',
		tilimit: 'max',
	}, {
		retry: 15,
	});
	const pagelist = data?.query?.pages?.[0]?.transcludedin;
	if (pagelist?.length) {
		await mapLimit(
			pagelist,
			5,
			async (page) => {
				const { pageid } = page;
				const result = await checkDeletionAuthors(api, pageid, 2, maintainlist);
				if (result.status === 'eligible' && await isCurrentDeletionRevision(api, pageid, 2, result.title, result.revid)) {
					await pageDelete(api, pageid);
				} else if (result.status === 'ineligible') {
					await cannotDelete(api, pageid);
				}
			},
		);
	} else {
		console.log('The pages that embed the {{ns2d}} do not exist currently.');
	}
	
});
