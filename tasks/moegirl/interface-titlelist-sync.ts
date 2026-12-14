import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { buildTitleblacklistSync } from './lib/titleblacklist-sync.ts';

const title = 'MediaWiki:Titleblacklist';

async function readTitleblacklist(api: MediaWikiApi) {
	const { data } = await api.post<{ query: { pages: Array<{
		title: string;
		pageid: number;
		missing?: boolean;
		redirect?: boolean;
		revisions?: Array<{ revid: number; content?: string }>;
	}> } }>({
		prop: 'revisions',
		titles: title,
		rvprop: 'ids|content',
	});
	const page = data.query.pages[0];
	const rev = page?.revisions?.[0];
	if (page?.title !== title || !page.pageid || page.missing || page.redirect || !rev?.revid || typeof rev.content !== 'string') {
		throw new Error('Cannot read a complete Titleblacklist revision.');
	}
	return { pageid: page.pageid, revid: rev.revid, content: rev.content };
}

await runTask('Interface/interface-titlelist-sync', async () => {
	const [zh, cm] = await Promise.all([createAndLogin('zh', 'abot'), createAndLogin('cm', 'abot')]);
	const [source, target] = await Promise.all([readTitleblacklist(zh), readTitleblacklist(cm)]);
	const text = buildTitleblacklistSync(source.content, target.content);
	if (text === target.content) {
		console.log('Commons Titleblacklist is already up to date.');
		return;
	}
	await safePostWithToken(cm, 'csrf', {
		action: 'edit',
		pageid: target.pageid,
		baserevid: target.revid,
		nocreate: true,
		text,
		summary: '同步全域[[zhmoe:MediaWiki:Titleblacklist|标题黑名单]]',
		bot: true,
		minor: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, {
		retry: 20,
	});
});
