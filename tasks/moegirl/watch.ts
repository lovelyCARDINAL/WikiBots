import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { isUtcSunday } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';

const PROPOSAL_CATEGORY_PAGEID = '374746';
const PRIVILEGED_USER_GROUPS = ['sysop', 'bot', 'patroller', 'staff', 'techeditor', 'interface-admin'];

const NAMESPACE_PREFIX_TO_ID = [
	['User:', '2'],
	['萌娘百科:', '4'],
] as const;

export const SUBPAGE_PREFIXES = [
	'萌娘百科:受损文件详细信息/',
	'萌娘百科:疑似错误语言标记报告/',
	'萌娘百科:疑似不当文件名数据/',
	'萌娘百科:公告/',
	'User:星海子/',
] as const;

export const PRUNE_DELETED_PREFIXES = [
	'萌娘百科:受损文件详细信息/',
	'萌娘百科:疑似错误语言标记报告/',
	'萌娘百科:疑似不当文件名数据/',
	'萌娘百科:公告/',
] as const;

function parseNamespacePrefix(prefix: string): { apnamespace: string; apprefix: string } {
	for (const [nsPrefix, apnamespace] of NAMESPACE_PREFIX_TO_ID) {
		if (prefix.startsWith(nsPrefix)) {
			return { apnamespace, apprefix: prefix.slice(nsPrefix.length) };
		}
	}
	throw new Error(`Unsupported watch prefix: ${prefix}`);
}

async function watch(api: MediaWikiApi, titles: string, unwatch = false) {
	await safePostWithToken(api, 'watch', {
		action: 'watch',
		titles,
		unwatch,
	}, {
		retry: 50,
	});
}

async function fetchPrivilegedUserPages(api: MediaWikiApi): Promise<string[]> {
	const { data: { query: { allusers } } } = await api.post<{
		query: { allusers: Array<{ name: string }> };
	}>({
		list: 'allusers',
		augroup: PRIVILEGED_USER_GROUPS,
		aulimit: 'max',
	}, {
		retry: 15,
	});
	return allusers.map(({ name }) => `User:${name}`);
}

async function fetchProposalCategoryPages(api: MediaWikiApi): Promise<string[]> {
	const { data: { query: { categorymembers } } } = await api.post<{
		query: { categorymembers: Array<{ title: string }> };
	}>({
		list: 'categorymembers',
		cmpageid: PROPOSAL_CATEGORY_PAGEID,
		cmprop: 'title',
		cmnamespace: '*',
		cmlimit: 'max',
	}, {
		retry: 15,
	});
	return categorymembers.map((member) => member.title);
}

/**
 * List non-redirect subpages under the given full-title prefixes.
 */
export async function fetchSubpagesByPrefixes(
	api: MediaWikiApi,
	prefixes: readonly string[] = SUBPAGE_PREFIXES,
): Promise<string[]> {
	const lists = await mapLimit([...prefixes], 5, async (prefix) => {
		const { apnamespace, apprefix } = parseNamespacePrefix(prefix);
		const titles: string[] = [];
		for await (const data of paginate<{
			query?: { allpages?: Array<{ title?: string }> };
		}>(api, {
			action: 'query',
			list: 'allpages',
			apnamespace,
			apprefix,
			apfilterredir: 'nonredirects',
			aplimit: 'max',
		}, {
			retry: 15,
		})) {
			for (const page of data.query?.allpages ?? []) {
				if (page.title) {
					titles.push(page.title);
				}
			}
		}
		return titles;
	});
	return lists.flat();
}

function toProjectTalkTitle(title: string): string {
	return title.replace(/^萌娘百科:/, '萌娘百科 talk:');
}

/**
 * Find watched Project-namespace subpages under `prefixes` whose subject and talk pages are both missing.
 */
export async function fetchDeletedWatchedSubpages(
	api: MediaWikiApi,
	existingTitles: Iterable<string>,
	prefixes: readonly string[] = PRUNE_DELETED_PREFIXES,
): Promise<string[]> {
	const existing = new Set(existingTitles);
	const candidates: string[] = [];
	for await (const data of paginate<{
		watchlistraw?: Array<{ title?: string }>;
	}>(api, {
		action: 'query',
		list: 'watchlistraw',
		wrnamespace: '4',
		wrlimit: 'max',
	}, {
		retry: 15,
	})) {
		for (const item of data.watchlistraw ?? []) {
			const { title } = item;
			if (title && !existing.has(title) && prefixes.some((prefix) => title.startsWith(prefix))) {
				candidates.push(title);
			}
		}
	}
	if (!candidates.length) {
		return [];
	}

	const uniqueCandidates = [...new Set(candidates)];
	const pagesToCheck = [...uniqueCandidates, ...uniqueCandidates.map(toProjectTalkTitle)];
	const missingPages = new Set<string>();
	for (const titles of splitAndJoin(pagesToCheck, 50)) {
		const { data } = await api.post<{
			query?: {
				pages?: Record<string, { title?: string; missing?: boolean | '' }>
					| Array<{ title?: string; missing?: boolean | '' }>;
			};
		}>({
			action: 'query',
			prop: 'info',
			titles,
			formatversion: '2',
		}, {
			retry: 15,
		});
		for (const page of Object.values(data.query?.pages ?? {})) {
			if (page.title && page.missing !== undefined && page.missing !== false) {
				missingPages.add(page.title);
			}
		}
	}
	return uniqueCandidates.filter((title) => missingPages.has(title) && missingPages.has(toProjectTalkTitle(title)));
}

/**
 * Collect all target pages, ensure they are watched, and prune deleted/archived entries.
 */
export async function syncWatchlist(api: MediaWikiApi, sunday = isUtcSunday()): Promise<void> {
	const [userPages, proposalPages, subpages] = await Promise.all([
		fetchPrivilegedUserPages(api),
		fetchProposalCategoryPages(api),
		fetchSubpagesByPrefixes(api),
	]);

	const watchlist = splitAndJoin(
		[...new Set([
			...userPages,
			...proposalPages,
			...subpages,
		])],
		50,
	);
	await mapLimit(
		watchlist,
		5,
		(result) => watch(api, result),
	);

	const unwatchCandidates = await fetchDeletedWatchedSubpages(api, subpages);

	if (sunday) {
		const { data: { watchlistraw: talklist } } = await api.post<{
			watchlistraw: Array<{ title: string }>;
		}>({
			list: 'watchlistraw',
			wrnamespace: '5',
			wrlimit: 'max',
			wrfromtitle: '萌娘百科_talk:讨论版',
			wrtotitle: '萌娘百科_talk:讨论页面',
		}, {
			retry: 15,
		});
		unwatchCandidates.push(
			...talklist
				.filter((member) => member.title.includes('存档'))
				.map((member) => member.title),
		);
	}

	const unwatchlist = splitAndJoin([...new Set(unwatchCandidates)], 50);
	await mapLimit(
		unwatchlist,
		5,
		(result) => watch(api, result, true),
	);
}

if (import.meta.main) {
	await runTask('Personal/watch', async () => {
		const api = await createAndLogin('zh', 'main');
		await syncWatchlist(api);
	});
}