
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwAllUser, MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import { deletePageById, removeDeletionTemplate } from '#lib/wiki/deletePage.ts';

async function ruleTest(api: MediaWikiApi, title: string, pageid: number, maintainlist: string[]): Promise<boolean> {
	const rootuser = title.replace(/^User:(.+?)(?:\/.*)?$/, '$1');

	const { data } = await api.post<MwQueryResponse<{
		pages?: Array<{ revisions?: Array<{ user: string }> }>;
	}>>({
		prop: 'revisions',
		pageids: pageid,
		rvprop: 'user',
		rvlimit: 'max',
		rvdir: 'newer',
	}, {
		retry: 15,
	});
	const revisions = data?.query?.pages?.[0]?.revisions;
	if (!revisions?.length) {
		return false;
	}
	const editlist: string[] = revisions.map((item) => item.user);

	const isCreator = editlist[0] === rootuser;
	const exuserlist = editlist.filter((element) => !maintainlist.includes(element) && element !== rootuser);

	return isCreator && exuserlist.length === 0;
}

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

	const maintainlist = await (async () => {
		const { data } = await api.post<MwQueryResponse<{ allusers?: MwAllUser[] }>>({
			list: 'allusers',
			augroup: ['sysop', 'bot', 'patroller', 'staff'],
			aulimit: 'max',
		}, {
			retry: 15,
		});
		return (data?.query?.allusers ?? []).map(({ name }) => name);
	})();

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
				const { title, pageid } = page;
				if (await ruleTest(api, title, pageid, maintainlist)) {
					await pageDelete(api, pageid);
				} else {
					await cannotDelete(api, pageid);
				}
			},
		);
	} else {
		console.log('The pages that embed the {{ns2d}} do not exist currently.');
	}
	
});