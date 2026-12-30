import type { MediaWikiApi } from 'wiki-saikou';
import { withReadablePage } from '#lib/api/pageReadProtection.ts';
import paginate from '#lib/api/paginate.ts';
import { postWithTokenOrSkipProtected } from '#lib/api/retry.ts';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import {
	brokenFileVolumeMarker,
	brokenFileVolumePrefix,
	isBrokenFileVolumeTitle,
	legacyBrokenFileVolumeHeader,
} from './broken-file-links-format.ts';

const projectNamespace = 4;
const step = '清理旧受损文件报告分卷';
const validId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0;

interface Volume {
	pageid: number;
	title: string;
}

interface VolumeRevision {
	revid?: number;
	user?: string;
	content?: string;
}

interface VolumeRead {
	query?: {
		pages?: Array<Volume & { missing?: boolean; redirect?: boolean; revisions?: VolumeRevision[] }>;
		userinfo?: { name?: string };
	};
}

function getRevisions(data: VolumeRead | undefined, { pageid, title }: Volume): VolumeRevision[] | undefined {
	const page = data?.query?.pages?.[0];
	return page?.pageid === pageid && page.title === title && !page.missing && !page.redirect
		&& Array.isArray(page.revisions) && page.revisions.length ? page.revisions : undefined;
}

async function getBotOnlyHead(api: MediaWikiApi, volume: Volume, owners: ReadonlySet<string>): Promise<number | undefined> {
	let head: number | undefined;
	for await (const data of paginate<VolumeRead>(api, {
		action: 'query',
		pageids: String(volume.pageid),
		prop: 'revisions',
		rvprop: 'ids|user',
		rvlimit: 'max',
		formatversion: 2,
	})) {
		const revisions = getRevisions(data, volume);
		if (data.warnings !== undefined || !revisions?.every(({ revid, user }) => validId(revid) && user && owners.has(user))) {
			return undefined;
		}
		head ??= revisions[0].revid;
	}
	return head;
}

async function listObsoleteVolumes(api: MediaWikiApi, activeTitles: ReadonlySet<string>): Promise<Map<number, Volume>> {
	const stale = new Map<number, Volume>();
	// Read the full listing before deleting anything.
	for await (const data of paginate<{ query?: { allpages?: Array<Volume & { ns: number }> } }>(api, {
		action: 'query',
		list: 'allpages',
		apnamespace: String(projectNamespace),
		apprefix: brokenFileVolumePrefix.slice(brokenFileVolumePrefix.indexOf(':') + 1),
		apfilterredir: 'nonredirects',
		aplimit: 'max',
		formatversion: 2,
	})) {
		const pages = data.query?.allpages;
		if (data.warnings !== undefined || !Array.isArray(pages)) {
			throw new Error('未确认旧受损文件报告分卷列表，未删除。');
		}
		for (const { pageid, title, ns } of pages) {
			if (ns === projectNamespace && validId(pageid) && typeof title === 'string'
				&& isBrokenFileVolumeTitle(title) && !activeTitles.has(title)) {
				stale.set(pageid, { pageid, title });
			}
		}
	}
	return stale;
}

export async function deleteObsoleteBrokenFileVolumes(
	api: MediaWikiApi,
	activeTitles: ReadonlySet<string>,
	botPasswordName: string,
	previousBotPasswordName: string,
): Promise<void> {
	const bot = botPasswordName.split('@')[0];
	if (!bot) {
		throw new Error('未确认受损文件报告机器人的账号，未删除。');
	}
	const owners = new Set([bot, previousBotPasswordName.split('@')[0]].filter(Boolean));
	const stale = await listObsoleteVolumes(api, activeTitles);
	for (const volume of stale.values()) {
		const { pageid, title } = volume;
		const head = await getBotOnlyHead(api, volume, owners);
		if (head === undefined) {
			console.warn(`${title}：无法确认仅由报告机器人编辑，保留。`);
			continue;
		}
		const response = await withReadablePage(title, () => api.post<VolumeRead>({
			action: 'query',
			pageids: String(pageid),
			prop: 'revisions',
			rvprop: 'ids|content|user',
			meta: 'userinfo',
			formatversion: 2,
		}));
		const revision = getRevisions(response?.data, volume)?.[0];
		const content = revision?.content;
		if (response?.data?.warnings !== undefined || response?.data?.query?.userinfo?.name !== bot
			|| revision?.revid !== head || !revision.user || !owners.has(revision.user)
			|| !(content?.startsWith(`${brokenFileVolumeMarker}\n`) || content?.startsWith(legacyBrokenFileVolumeHeader))) {
			console.warn(`${title}：无法确认仍为旧的机器人分卷，保留。`);
			continue;
		}
		const deleted = await postWithTokenOrSkipProtected<{ delete?: { title?: string; logid?: number } }>(api, 'csrf', {
			action: 'delete',
			pageid,
			assert: 'user',
			assertuser: bot,
			reason: '受损文件报告：移除已不再使用的分卷',
			watchlist: 'nochange',
		}, {
			confirm(output) {
				if (output?.delete?.title !== title || !validId(output.delete.logid)) {
					throw new Error(`未确认删除旧受损文件报告分卷：${title}`);
				}
			},
		});
		if (!deleted) {
			markTaskIncomplete(step, `${title} 受保护，未删除。`);
		}
	}
}
