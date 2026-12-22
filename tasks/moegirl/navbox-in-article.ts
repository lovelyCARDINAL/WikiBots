import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchReadableRevisionPages } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

Parser.config = 'moegirl';

async function querySearch(api: MediaWikiApi, srsearch: string): Promise<Array<{ pageid: number }>> {
	const { data } = await api.post<MwQueryResponse<{
		search?: Array<{ pageid: number }>;
	}>>({
		list: 'search',
		srsearch,
		srnamespace: '0|4|12',
		srlimit: 'max',
		srinfo: '',
		srprop: '',
	}, {
		retry: 25,
	});
	return data?.query?.search ?? [];
}

await runTask('Navbox/article', async () => {
	const api = await createAndLogin('zh', 'ibot');

	const pageids = await Promise.all([
		querySearch(api, 'hastemplate:"navbox" insource:"navbox"'),
		querySearch(api, 'insource:"invoke:nav"'),
		querySearch(api, 'insource:"大家族" hastemplate:"大家族"'),
	]).then((result) => [...new Set(result.flat().map(({ pageid }) => pageid))]);

	if (!pageids.length) {
		console.log('No navbox pages found.');
		return;
	}

	const navdata = new Set<[string, string | undefined]>();

	for (const chunk of splitAndJoin(pageids, 500)) {
		const pages = await fetchReadableRevisionPages<{ title: string; revisions?: Array<{ content?: string }> }>(api, {
			prop: 'revisions',
			pageids: chunk,
			rvprop: 'content',
		}, {
			retry: 25,
		});
		for (const { title, revisions } of pages) {
			const content = revisions?.[0]?.content;
			if (!content) {
				continue;
			}
			const wikitext = Parser.parse(content, true);
			const template = wikitext.querySelector<TranscludeToken>('template:regex("name, /^Template:(?:Navbox(?:_with_collapsible_groups|_with_columns)?|大家族(?:模板)?)$/i"), magic-word#invoke[module=Module:Nav]');
			if (template) {
				const name = template.getValue('name')?.trim();
				const talkpage = Parser.normalizeTitle(title).toTalkPage().getTitle();
				navdata.add([talkpage, name]);
			}
		}
	}

	const talkpages = await api.post<{
		query?: { categorymembers?: Array<{ title: string }> };
	}>({
		list: 'categorymembers',
		cmtitle: 'Category:页面中存在错误的大家族模板',
		cmlimit: 'max',
		cmprop: 'title',
	}, {
		retry: 25,
	}).then(({ data }) => new Set((data?.query?.categorymembers ?? []).map(({ title }) => Parser.normalizeTitle(title).getTitle())));

	for (const data of navdata) {
		if (talkpages.has(data[0]) || data[0] === 'Help_talk:常用模板' || data[0] === 'Help_talk:Navbox问与答') {
			navdata.delete(data);
		}
	}
	
	await mapLimit([...navdata], 5, async ([title, name]) => {
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			title,
			prependtext: `{{warn navbox|name=${name}}}\n\n`,
			summary: '提醒页面中存在错误的大家族模板',
			notminor: true,
			bot: true,
			tags: 'Bot',
			watchlist: 'nochange',
		}, {
			retry: 50,
		});
	});
});
