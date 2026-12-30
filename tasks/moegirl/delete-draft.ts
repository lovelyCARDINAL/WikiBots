import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwAllUser, MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import { deletePageById, removeDeletionTemplate } from '#lib/wiki/deletePage.ts';
import { processDeletionCandidates } from '#moegirl/lib/deletion-candidates.ts';

async function pageDelete(api: MediaWikiApi, pageid: number) {
	await deletePageById(api, pageid, '自动删除悬挂{{[[Template:nsdd|nsdd]]}}的草稿页面');
}

async function cannotDelete(api: MediaWikiApi, pageid: number) {
	await removeDeletionTemplate(
		api,
		pageid,
		/(?:<noinclude>\s*)?{{\s*(?:T:|模板:|[样樣]板:|Template:)?\s*nsdd\s*}}(?:\s*<\/noinclude>)?/gi,
	);
}

await runTask('Clean/draftDelete', async () => {
	const api = await createAndLogin('zh', 'abot');

	const maintainlist = new Set<string>();
	for await (const data of paginate<MwQueryResponse<{ allusers?: MwAllUser[] }>>(api, {
		list: 'allusers',
		augroup: ['bot'],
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
		pages?: Array<{ transcludedin?: Array<{ pageid: number }> }>;
	}>>({
		prop: 'transcludedin',
		titles: 'Template:Nsdd',
		tiprop: 'pageid',
		tinamespace: '118',
		tilimit: 'max',
	}, {
		retry: 15,
	});
	const pagelist = data?.query?.pages?.[0]?.transcludedin;
	if (pagelist?.length) {
		await processDeletionCandidates(api, pagelist, 118, maintainlist, { 'delete': pageDelete, reject: cannotDelete });
	} else {
		console.log('The pages that embed the {{nsdd}} do not exist currently.');
	}
	
});
