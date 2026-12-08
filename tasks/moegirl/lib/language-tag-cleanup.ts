import type { MediaWikiApi } from 'wiki-saikou';
import { withReadablePage } from '#lib/api/pageReadProtection.ts';
import paginate from '#lib/api/paginate.ts';
import { postWithTokenOrSkipProtected } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import { isValidLanguageTagPageId, type LanguageTagPage } from './language-tag-incremental.ts';
import { isLanguageTagVolumeTitle, languageTagReportTitle, languageTagVolumeMarker } from './language-tag-report.ts';

const projectNamespace = 4;
const step = '删除过期语言标记报告分卷';
type Volume = { pageid: number; title: string };
interface RevisionRead {
	query?: { pages?: LanguageTagPage[]; userinfo?: { name?: string } };
	warnings?: unknown;
}

async function wasEditedByAnotherUser(api: MediaWikiApi, { pageid, title }: Volume, bot: string): Promise<boolean> {
	const { data } = await api.post<RevisionRead>({
		action: 'query',
		pageids: String(pageid),
		prop: 'revisions',
		rvexcludeuser: bot,
		rvlimit: 1,
		rvprop: 'ids',
		formatversion: 2,
	});
	const page = data?.query?.pages?.[0];
	// Refuse deletion on any ambiguous or incomplete history response.
	return !data || data.warnings !== undefined || data.continue !== undefined || !Object.hasOwn(data, 'batchcomplete')
		|| page?.pageid !== pageid || page.title !== title || Boolean(page.missing || page.redirect)
		|| page.revisions !== undefined && (!Array.isArray(page.revisions) || page.revisions.length !== 0);
}

async function removeVolume(api: MediaWikiApi, volume: Volume): Promise<void> {
	const { pageid, title } = volume;
	const bot = config.moegirl.sites.zh.abot.name.split('@')[0];
	if (await wasEditedByAnotherUser(api, volume, bot)) {
		console.warn(`${title}：无法确认只有当前机器人修改过，保留。`);
		return;
	}
	const response = await withReadablePage(title, () => api.post<RevisionRead>({
		action: 'query',
		pageids: String(pageid),
		prop: 'revisions',
		rvprop: 'ids|content|user',
		meta: 'userinfo',
		formatversion: 2,
	}));
	if (!response) {
		markTaskIncomplete(step, `${title} 的内容受到访问限制。`);
		return;
	}
	const { data } = response;
	const page = data?.query?.pages?.[0];
	const revision = page?.revisions?.[0];
	if (data?.warnings !== undefined || data?.query?.userinfo?.name !== bot || page?.pageid !== pageid || page.title !== title
		|| page.missing || page.redirect || !isValidLanguageTagPageId(revision?.revid)
		|| revision?.user !== bot || !revision.content?.startsWith(`${languageTagVolumeMarker}\n`)) {
		console.warn(`${title}：无法确认当前修订属于机器人分卷，保留。`);
		return;
	}
	// action=delete has no base revision parameter, so inspect immediately before deletion.
	const result = await postWithTokenOrSkipProtected<{ delete?: { title?: string; logid?: number } }>(api, 'csrf', {
		action: 'delete',
		pageid,
		assert: 'user',
		assertuser: bot,
		reason: '语言标记报告：移除已不再使用的分卷',
		watchlist: 'nochange',
	}, {
		confirm(output) {
			if (output?.delete?.title !== title || !isValidLanguageTagPageId(output.delete?.logid)) {
				throw new Error(`未确认删除过期报告分卷：${title}`);
			}
		},
	});
	if (!result) {
		markTaskIncomplete(step, `${title} 受保护，未删除。`);
	}
}

export async function deleteObsoleteLanguageTagVolumes(api: MediaWikiApi, activeTitles: ReadonlySet<string>): Promise<void> {
	const stale = new Map<number, Volume>();
	for await (const data of paginate<{ query?: { allpages?: Array<Volume & { ns: number }> } }>(api, {
		action: 'query',
		list: 'allpages',
		apnamespace: String(projectNamespace),
		apprefix: `${languageTagReportTitle.slice(languageTagReportTitle.indexOf(':') + 1)}/`,
		apfilterredir: 'nonredirects',
		aplimit: 'max',
		formatversion: 2,
	})) {
		const allpages = data.query?.allpages;
		if (data.warnings || !Array.isArray(allpages)) {
			throw new Error('未确认过期语言标记报告分卷列表，未删除。');
		}
		for (const { pageid, title, ns } of allpages) {
			if (ns === projectNamespace && isValidLanguageTagPageId(pageid) && isLanguageTagVolumeTitle(title) && !activeTitles.has(title)) {
				stale.set(pageid, { pageid, title });
			}
		}
	}
	for (const volume of stale.values()) {
		await removeVolume(api, volume);
	}
}
