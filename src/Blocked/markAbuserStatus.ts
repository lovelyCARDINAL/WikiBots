import { MediaWikiApiError } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import type { MwQueryResponse } from '../types/mediawiki.d.ts';
import mapLimit from '../utils/common/concurrency.ts';
import { runTask } from '../utils/common/runTask.ts';
import { createAndLogin } from '../utils/core/createApi.ts';
import { safePostWithToken } from '../utils/core/retry.ts';

Parser.config = 'moegirl';

// 以萌娘百科公告确认完成 MediaWiki 1.43 升级的时间为日志查询下限。
const abuseLogSince = '2025-07-21T09:33:00Z';

await runTask('Blocked/markAbuserStatus', async () => {
	const api = await createAndLogin('zh', 'abot');

	const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await api.post<MwQueryResponse<{
		pages: Array<{ revisions: Array<{ content: string }> }>;
	}>>({
		prop: 'revisions',
		titles: '萌娘百科:长期破坏者',
		rvprop: 'content',
	}, {
		retry: 25,
	});

	const root = Parser.parse(content, false, 10); // 不解析语言变体转换
	const selector = 'list + link[name^=User:], list + html#span + link[name^=User:]';
	const users = root.querySelectorAll(selector);
	const linesWithTemplate = new Set(root.querySelectorAll('template#Template:No_abuselog').map((token) => token.getBoundingClientRect().top));
	const time = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

	await mapLimit(users, 5, async (user) => {
		const rect = user.getBoundingClientRect();
		const name = user.name?.slice(5);
		if (!name) {
			return;
		}
		const endLine = rect.top + rect.height - 1;
		if (linesWithTemplate.has(endLine)) {
			return;
		}

		const { data: { query: { usercontribs } } } = await api.post<MwQueryResponse<{ usercontribs: unknown[] }>>({
			list: 'usercontribs',
			uclimit: '1',
			ucend: time,
			ucuser: name,
		}, {
			retry: 25,
		});
		if (usercontribs.length) {
			return;
		}

		let abuselog: unknown[];
		try {
			const { data } = await api.post<MwQueryResponse<{ abuselog: unknown[] }>>({
				list: 'abuselog',
				afluser: name,
				afllimit: '1',
				afldir: 'older',
				aflend: abuseLogSince,
			}, {
				retry: 25,
			});
			({ abuselog } = data.query);
		} catch (error) {
			if (!MediaWikiApiError.is(error)
				|| error.code !== 'internal_api_error_MediaWiki\\Extension\\AbuseFilter\\Filter\\FilterNotFoundException') {
				throw error;
			}
			console.warn(`跳过 ${name}：无法确认滥用日志，${error.message}`);
			return;
		}
		if (!abuselog.length) {
			user.after(' {{No abuselog}}');
		}
	});

	await safePostWithToken(api, 'csrf', {
		action: 'edit',
		title: '萌娘百科:长期破坏者',
		text: String(root),
		bot: true,
		nocreate: true,
		tags: 'Bot',
		summary: '更新长期破坏者账号状态',
		watchlist: 'nochange',
	}, {
		retry: 50,
		noCache: true,
	});

});
