import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';

Parser.config = 'moegirl';

const SITE_LIST = ['zh', 'cm'] as const;
const PAGE_LIST = [
	'MediaWiki:Autoblock_whitelist',
	'MediaWiki:Captcha-addurl-whitelist',
	'MediaWiki:Captcha-ip-whitelist',
	'MediaWiki:Echo-blacklist',
	'MediaWiki:Email-blacklist',
	'MediaWiki:Email-whitelist',
	'MediaWiki:External_image_whitelist',
	'MediaWiki:Filename-prefix-blacklist',
	'MediaWiki:Pageimages-blacklist',
	'MediaWiki:Spam-blacklist',
	'MediaWiki:Spam-whitelist',
	'MediaWiki:Titleblacklist',
	'MediaWiki:Titlewhitelist',
	'MediaWiki:Bad_image_list',
];

await runTask('Interface/visibility', async () => {
	await Promise.all(SITE_LIST.map(async (site) => {
		const api = await createAndLogin(site, 'abot');

		const { data: { query: { pages } } } = await api.post<{
			query: { pages: Array<{ pageid: number; missing?: boolean; revisions: Array<{ content: string }> }> };
		}>({
			prop: 'revisions',
			titles: PAGE_LIST,
			rvprop: 'content',
		}, {
			retry: 25,
		});

		const targets = pages
			.map(({ pageid, missing, revisions }): [number, string] | false => !missing && [pageid, revisions[0].content])
			.filter((item): item is [number, string] => Boolean(item));
		await mapLimit(
			targets,
			5,
			async ([pageid, content]) => {
				const parser = Parser.parse(content, true);
				if (parser.text().length !== 0) {
					const firstNewline = content.indexOf('\n');
					const text = firstNewline === -1
						? content
						: `${content.slice(0, firstNewline)}<onlyinclude></onlyinclude>${content.slice(firstNewline)}`;
					await safePostWithToken(api, 'csrf', {
						action: 'edit',
						pageid,
						text,
						minor: true,
						bot: true,
						nocreate: true,
						tags: 'Bot',
						summary: 'Add onlyinclude tag',
						watchlist: 'nochange',
					}, {
						retry: 25,
						noCache: true,
					});
				}
			},
		);
	}));

});