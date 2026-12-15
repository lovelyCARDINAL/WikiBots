import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { fetchJson } from '#lib/api/fetchJson.ts';
import paginate from '#lib/api/paginate.ts';
import { queryWithRetry, safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { DAY_MS, formatCST, maxTimestamp, type DateInput } from '#lib/runtime/date.ts';

const GHIA_HISTORY_URL = 'https://raw.githubusercontent.com/MoegirlPediaInterfaceAdmins/MoegirlPediaInterfaceCodes/master/src/global/zh/GHIAHistory.json';
const NO_EDIT_HTML = '<i style="color:red">无相关编辑</i>';
const NO_WRAP = 'style="white-space: nowrap"';

const now = Date.now();
export const maintainerTime = {
	0: new Date(now).toISOString(),
	30: new Date(now - 30 * DAY_MS).toISOString(),
	60: new Date(now - 60 * DAY_MS).toISOString(),
	90: new Date(now - 90 * DAY_MS).toISOString(),
	180: new Date(now - 180 * DAY_MS).toISOString(),
	365: new Date(now - 365 * DAY_MS).toISOString(),
};

export const timestampCST = (timestamp: DateInput): string => formatCST(timestamp, true);
export const userInfo = (user: string): string => `{{#Avatar:${user}|class=userlink-avatar-small}}{{User|${user}}}`;

export interface MaintainerQueryResponse {
	query?: {
		pages?: Array<{ revisions?: Array<{ content?: string }> }>;
		allusers?: Array<{ name: string }>;
		usercontribs?: Array<{ timestamp: string }>;
		logevents?: Array<{ timestamp: string }>;
	};
}

export const safeMaintainerPost = (api: MediaWikiApi, params: MwApiParams) => queryWithRetry<MaintainerQueryResponse>(api, params, { label: 'Maintainer query' });

export const queryContribs = async (
	api: MediaWikiApi,
	users: string[],
	ucnamespace: string,
	ucend: string,
): Promise<Array<{ user: string; title: string; timestamp: string; ns?: number }>> => {
	if (!users?.length) {
		return [];
	}
	const chunks: string[][] = [];
	for (let i = 0; i < users.length; i += 15) {
		chunks.push(users.slice(i, i + 15));
	}
	const chunkResults = await mapLimit(chunks, 2, async (userChunk) => {
		const result = [];
		for await (const data of paginate(api, {
			list: 'usercontribs',
			uclimit: 'max',
			ucstart: maintainerTime[0],
			ucend,
			ucnamespace,
			ucuser: userChunk,
			ucprop: 'title|timestamp',
		}, { retry: 15 })) {
			if (data?.query?.usercontribs) {
				result.push(...data.query.usercontribs);
			}
		}
		return result;
	});
	return chunkResults.flat();
};

// GHIA 仓库侧对应 scripts/generateCommitsHistory/pathValidators.js 的 interfaceAdminPathValidator。
const isInterfaceAdminEdit = ({ ns, title }: { ns?: number; title: string }): boolean => ns === 274 || ns === 8 && /\.(?:css|js)$/i.test(title);

const queryLatestInterfaceAdminEdit = async (api: MediaWikiApi, user: string): Promise<string | undefined> => {
	try {
		for await (const data of paginate<{ query?: { usercontribs?: Array<{ ns: number; title: string; timestamp: string }> } }>(api, {
			list: 'usercontribs',
			uclimit: '50',
			ucstart: maintainerTime[180],
			ucend: maintainerTime[365],
			ucnamespace: '8|274',
			ucuser: user,
			ucprop: 'title|timestamp',
		})) {
			const latest = data.query?.usercontribs?.find(isInterfaceAdminEdit);
			if (latest) {
				return latest.timestamp;
			}
		}
	} catch (err) {
		console.warn(`queryLatestInterfaceAdminEdit failed for ${user}:`, err instanceof Error ? err.message : String(err));
	}
};

export const queryLatestEvents = async (api: MediaWikiApi, user: string, end: string, isCm: boolean): Promise<string> => {
	try {
		const { data } = await safeMaintainerPost(api, {
			list: 'usercontribs|logevents',
			uclimit: '1',
			lelimit: '1',
			ucstart: maintainerTime[0],
			lestart: maintainerTime[0],
			ucend: end,
			leend: end,
			ucnamespace: '*',
			ucuser: user,
			leuser: user,
			ucprop: 'timestamp',
			leprop: 'timestamp',
			uctag: 'Bot',
			letag: 'Bot',
		});
		const usercontribs = data?.query?.usercontribs || [];
		const logevents = data?.query?.logevents || [];
		const contribsTimestamp = usercontribs.length
			? timestampCST(usercontribs[0].timestamp)
			: isCm || ['AnnAngela-bbot', 'AnnAngela-cbot', '星海-oversightbot', '星海-userrightsbot', '萌百娘', 'SILI bot'].includes(user)
				? '-'
				: NO_EDIT_HTML;
		const logeventsTimestamp = logevents.length ? timestampCST(logevents[0].timestamp) : '-';
		return `|| ${contribsTimestamp} || ${logeventsTimestamp} `;
	} catch (err) {
		console.warn(`queryLatestEvents failed for ${user}:`, err instanceof Error ? err.message : String(err));
		return '|| - || - ';
	}
};

export const fetchGhiaHistory = async (): Promise<GhiaHistory> => {
	const data = await fetchJson(GHIA_HISTORY_URL, 6, 'fetchGhiaHistory', (payload) => payload);
	if (!data || typeof data !== 'object' || !('users' in data)
		|| !data.users || typeof data.users !== 'object' || Array.isArray(data.users)) {
		throw new Error('Expected a GHIA history summary with a users object');
	}
	const validCount = (value: unknown): boolean => Boolean(value && typeof value === 'object'
		&& '180d' in value && typeof value['180d'] === 'number'
		&& Number.isSafeInteger(value['180d']) && value['180d'] >= 0);
	for (const summary of Object.values(data.users) as unknown[]) {
		if (!summary || typeof summary !== 'object' || !('interface' in summary) || !validCount(summary.interface)
			|| !('widget' in summary) || !validCount(summary.widget) || !('lastInterfaceAdminEdit' in summary)
			|| summary.lastInterfaceAdminEdit !== null && (typeof summary.lastInterfaceAdminEdit !== 'string'
				|| !Number.isFinite(Date.parse(summary.lastInterfaceAdminEdit)))) {
			throw new Error('Invalid GHIA history user summary');
		}
	}
	return { users: data.users as Record<string, GhiaSummary> };
};

export const updateMaintainerPage = async (zhapi: MediaWikiApi, pageid: string, text: string): Promise<void> => {
	await safePostWithToken(zhapi, 'csrf', {
		action: 'edit',
		pageid,
		text,
		summary: '更新活跃度数据',
		bot: true,
		notminor: true,
		nocreate: true,
		tags: 'Bot',
		watchlist: 'nochange',
	}, { required: true, retry: 50 });
};

const formatContribCount = (contribsCount: number, minCount: number): string => {
	if (!contribsCount) {
		return `data-sort-value="0"|${NO_EDIT_HTML}`;
	}
	return contribsCount >= minCount
		? `data-sort-value="${contribsCount}"|${contribsCount}次`
		: `data-sort-value="${contribsCount}"|<span style="color:red">${contribsCount}次</span>`;
};

export const renderContribRows = (
	users: string[],
	contribsList: Array<{ user: string; title: string; timestamp: string }>,
	minCount: number,
	excludeSandbox = false,
): string => users.map((user) => {
	const contribsData = contribsList.filter((item) => item.user === user && (!excludeSandbox || !/Sandbox|测试|沙盒/i.test(item.title)));
	const count = formatContribCount(contribsData.length, minCount);
	const latest = maxTimestamp(contribsData.map((item) => item.timestamp));
	const timestamp = latest !== null ? timestampCST(latest) : NO_EDIT_HTML;
	return `|-\n| ${NO_WRAP} | ${userInfo(user)} || ${count} || ${NO_WRAP} | ${timestamp}\n`;
}).join('');

interface GhiaHistory {
	users?: Record<string, GhiaSummary>;
}

interface GhiaSummary {
	'interface'?: { '180d'?: number };
	widget?: { '180d'?: number };
	// 由界管库 scripts/generateCommitsHistory/summarizeHistory.js 输出；字段或格式变更须同步。
	lastInterfaceAdminEdit?: string | null;
}

export const renderInterfaceAdminRow = async (
	user: string,
	contribsList: Array<{ user: string; title: string; timestamp: string; ns?: number }>,
	ghiaData: GhiaHistory,
	zhapi: MediaWikiApi,
	cmapi: MediaWikiApi,
): Promise<string> => {
	const contribsData = contribsList.filter((item) => item.user === user);
	const nsContribsData = contribsData.filter(isInterfaceAdminEdit);
	const summary = ghiaData.users?.[`U:${user}`];
	const ghiaContribsCount = (summary?.interface?.['180d'] ?? 0) + (summary?.widget?.['180d'] ?? 0);

	const count = formatContribCount(contribsData.length + ghiaContribsCount, 3);
	const siteEdits = nsContribsData.length
		? nsContribsData.map(({ timestamp }) => timestamp)
		: await Promise.all([queryLatestInterfaceAdminEdit(zhapi, user), queryLatestInterfaceAdminEdit(cmapi, user)]);
	const ghiaTimestamp = maxTimestamp([summary?.lastInterfaceAdminEdit]);
	const latestTimestamp = maxTimestamp([
		...siteEdits,
		ghiaTimestamp !== null && ghiaTimestamp >= Date.parse(maintainerTime[365]) ? ghiaTimestamp : null,
	]);
	const timestamp = latestTimestamp !== null ? timestampCST(latestTimestamp) : '未查到专项编辑';

	return `|-\n| ${NO_WRAP} | ${userInfo(user)} || ${count} || ${NO_WRAP} | ${timestamp}\n`;
};
