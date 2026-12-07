import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { paginateReadableRevisions } from '#lib/api/readableRevisions.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import type { MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import { getNavboxNameContinuation, processNavboxNameBatches } from '#lib/wiki/navbox-name-continuation.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

Parser.config = 'moegirl';

async function querySearch(api: MediaWikiApi, srsearch: string) {
	const { data: { query: { search } } } = await api.post<MwQueryResponse<{
		search: Array<{ title: string; pageid: number }>;
	}>>({
		list: 'search',
		srsearch,
		srnamespace: '10',
		srlimit: 'max',
		srinfo: '',
		srprop: '',
	}, {
		retry: 25,
	});
	return search;
}

await runTask('Navbox/fixName', async () => {
	const continuation = getNavboxNameContinuation();
	const api = await createAndLogin('zh', 'ibot');

	const discover = async (): Promise<number[]> => {
		const search = await Promise.all([
			querySearch(api, 'hastemplate:"navbox" insource:"name" insource:"navbox"'),
			querySearch(api, 'insource:"invoke:nav" insource:"name"'),
			querySearch(api, 'hastemplate:"大家族" insource:"name" insource:"大家族"'),
		]);
		return search.flat()
			.filter(({ title, pageid }) => Number.isSafeInteger(pageid) && pageid > 0
				&& !/Template:(?:Navbox|大家族|沙盒|Sandbox)|\/doc/.test(title))
			.map(({ pageid }) => pageid);
	};
	const apply = async (pageids: string | number[]): Promise<void> => {
		type Page = { ns: number; title: string; redirect?: boolean; revisions?: Array<{ revid: number; content?: string }> };
		const pages: Page[] = [];
		for await (const data of paginateReadableRevisions<{ query?: { pages?: Page[] } }>(api, {
			prop: 'info|revisions',
			pageids: typeof pageids === 'string' ? pageids : pageids.map(String),
			rvprop: 'ids|content',
		}, { retry: 25 })) {
			if (data.warnings || !Array.isArray(data.query?.pages)) {
				throw new Error('萌百未返回完整的 Navbox 最新修订');
			}
			pages.push(...data.query.pages);
		}
		await mapLimit(pages, 5, async ({ ns, title, redirect, revisions }) => {
			const revision = revisions?.[0];
			if (ns !== 10 || redirect || !revision?.revid || typeof revision.content !== 'string') {
				return;
			}
			const { content, revid } = revision;
			const wikitext = Parser.parse(content, true);
			const navToken = wikitext.querySelector<TranscludeToken>('template:regex("name, /^Template:(?:Navbox(?:_with_collapsible_groups|_with_columns)?|大家族(?:模板)?)$/i"), magic-word#invoke[module=Module:Nav]');
			const name = navToken?.getValue('name')?.trim();
			if (!name) {
				console.log(`${title} 找不到navbox或缺失name参数。`);
				return;
			}
			const value = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
			const titleValue = title.replace('Template:', '');
			if (value.replaceAll('_', ' ') !== titleValue) {
				const regex = new RegExp(`(\\|\\s*name\\s*=\\s*)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
				await safePostWithToken(api, 'csrf', {
					action: 'edit',
					title,
					text: content.replace(regex, `$1${titleValue}`),
					baserevid: revid,
					nocreate: true,
					bot: true,
					tags: 'Bot',
					watchlist: 'nochange',
					summary: `修复Navbox模板name参数：${name} → ${titleValue}`,
				}, {
					retry: 50,
				});
			}
		});
	};
	if (continuation) {
		await processNavboxNameBatches(continuation, discover, apply);
	} else {
		await mapLimit(splitAndJoin([...new Set(await discover())], 500), 5, (pageIds) => apply(pageIds));
	}
});
