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

const emptyInclude = '<onlyinclude></onlyinclude>';

export function planInterfaceTransclusionGuard(content: string): { status: 'unchanged' | 'unsafe' } | { status: 'edit'; text: string } {
	if (!Parser.parse(content, true).text().trim()) {
		return { status: 'unchanged' };
	}
	// Keep the preformatted wrapper intact and only append to a configuration comment.
	const comment = /^[\t ]*#(?![^\r\n]*<\/?pre\b)[^\r\n]*/imu.exec(content);
	if (!comment) {
		return { status: 'unsafe' };
	}
	const at = comment.index + comment[0].length;
	const text = content.slice(0, at) + emptyInclude + content.slice(at);
	return Parser.parse(text, true).text().trim() ? { status: 'unsafe' } : { status: 'edit', text };
}

interface InterfacePage {
	pageid: number;
	title: string;
	missing?: boolean;
	redirect?: boolean;
	revisions?: Array<{ revid: number; content?: string }>;
}

if (import.meta.main) {
	await runTask('Interface/visibility', async () => {
		await Promise.all(SITE_LIST.map(async (site) => {
			const api = await createAndLogin(site, 'abot');
			const { data: { query: { pages } } } = await api.post<{ query: { pages: InterfacePage[] } }>({
				prop: 'revisions',
				titles: PAGE_LIST,
				rvprop: 'ids|content',
			}, {
				retry: 25,
			});

			await mapLimit(pages, 5, async ({ pageid, title, missing, redirect, revisions }) => {
				if (missing || redirect) {
					return;
				}
				const rev = revisions?.[0];
				if (typeof rev?.content !== 'string' || !rev.revid) {
					throw new Error(`无法读取 ${site} ${title} 的源码或版本号。`);
				}
				const plan = planInterfaceTransclusionGuard(rev.content);
				if (plan.status === 'unsafe') {
					console.warn(`${site} ${title}：找不到安全的防嵌入标记位置，跳过。`);
				}
				if (plan.status !== 'edit') {
					return;
				}
				await safePostWithToken(api, 'csrf', {
					action: 'edit',
					pageid,
					text: plan.text,
					baserevid: rev.revid,
					minor: true,
					bot: true,
					nocreate: true,
					tags: 'Bot',
					summary: 'Add onlyinclude tag',
					watchlist: 'nochange',
				}, {
					retry: 25,
					skipEditConflict: true,
				});
			});
		}));
	});
}
