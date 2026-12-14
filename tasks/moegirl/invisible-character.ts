import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin, type SiteKey } from '#lib/api/createApi.ts';
import { fetchReadableRevisionPages } from '#lib/api/readableRevisions.ts';
import { assertEditSuccess, isEditConflict, warnPageProtection } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { markTaskIncomplete, recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';

const site = (process.env.SITE || 'zh') as Extract<SiteKey, 'zh' | 'cm'>;

const regexMap = {
	'180e': /[\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\u3164\uFEFF]+/g,
	3164: /[\u180E\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\uFEFF]+/g,
	'default': /[\u180E\u2005-\u200C\u200E\u200F\u2028-\u202F\u205F\u2060-\u206E\u3164\uFEFF]+/g,
};

const replaceSpecialCharacters = (wikitext: string, pageid: number, setting: Record<string, number[] | undefined>): string => {
	switch (true) {
		case setting['180e']?.includes(pageid):
			return wikitext.replaceAll(regexMap['180e'], '');
		case setting['3164']?.includes(pageid):
			return wikitext.replaceAll(regexMap['3164'], '');
		default:
			return wikitext.replaceAll(regexMap.default, '');
	}
};

interface RevisionSnapshot {
	content?: string;
	revid?: number;
}

interface RevisionPage {
	pageid: number;
	revisions?: RevisionSnapshot[];
}

function fetchLatestRevisions(api: MediaWikiApi, pageids: string) {
	return fetchReadableRevisionPages<RevisionPage>(api, {
		prop: 'revisions',
		pageids,
		rvprop: 'ids|content',
	}, {
		retry: 15,
	});
}

export async function cleanInvisibleCharacterPage(
	api: MediaWikiApi,
	pageid: number,
	revision: RevisionSnapshot | undefined,
	setting: Record<string, number[] | undefined>,
): Promise<void> {
	const label = `edit(pageid=${pageid})`;
	const maxConflictRetries = 2;
	let current = revision;
	try {
		for (let attempt = 0; ; attempt++) {
			const { content, revid } = current ?? {};
			if (typeof content !== 'string') {
				if (attempt > 0) {
					markTaskIncomplete(label, '编辑冲突后无法读取最新版本。');
				}
				return;
			}
			const text = replaceSpecialCharacters(content, pageid, setting);
			if (text === content) {
				return;
			}
			if (typeof revid !== 'number' || !Number.isSafeInteger(revid) || revid <= 0) {
				markTaskIncomplete(label, '缺少有效的版本 ID，未保存。');
				return;
			}
			try {
				const { data } = await api.postWithToken('csrf', {
					action: 'edit',
					pageid,
					baserevid: revid,
					text,
					minor: true,
					bot: true,
					nocreate: true,
					tags: 'Bot',
					summary: '移除不可见字符',
					watchlist: 'nochange',
				}, {
					retry: 50,
				});
				assertEditSuccess(data);
				console.log(JSON.stringify(data));
				return;
			} catch (error) {
				if (!isEditConflict(error) || attempt >= maxConflictRetries) {
					throw error;
				}
			}
			const pages = await fetchLatestRevisions(api, String(pageid));
			current = pages.find((page) => page.pageid === pageid)?.revisions?.[0];
			if (current?.revid === revid) {
				markTaskIncomplete(label, '编辑冲突后未取得新版本，未重发旧编辑。');
				return;
			}
		}
	} catch (error) {
		if (warnPageProtection(error, label)) {
			return;
		}
		const message = error instanceof Error ? error.message : String(error);
		recordWriteFailure(label, message);
		console.error(`${label} 执行失败:`, message);
		process.exitCode = 1;
	}
}

async function cleanInvisibleCharacters(): Promise<void> {
	const api = await createAndLogin(site, 'bot');

	const { data: { query: { recentchanges, pages: [{ revisions: [{ content }] }] } } } = await api.post<{
		query: {
			recentchanges: Array<{ pageid: number }>;
			pages: Array<{ revisions: Array<{ content: string }> }>;
		};
	}>({
		prop: 'revisions',
		titles: 'User:星海子/BotConfig/invisibleCharacter.json',
		rvprop: 'content',
		list: 'recentchanges',
		rcprop: 'timestamp|ids',
		rcend: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString(),
		rclimit: 'max',
		rcnamespace: '*',
		rctag: 'invisibleCharacter',
		rctoponly: true,
	}, {
		retry: 15,
	});

	const setting = JSON.parse(content || '{}');
	const pagelists = splitAndJoin(
		recentchanges.map(({ pageid }: { pageid: number }) => pageid),
		500,
	);
	if (pagelists.length) {
		await mapLimit(pagelists, 5, async (pagelist) => {
			const pages = await fetchLatestRevisions(api, pagelist);
			await mapLimit(pages, 5, async ({ pageid, revisions }) => {
				await cleanInvisibleCharacterPage(api, pageid, revisions?.[0], setting);
			});
		});
	} else {
		console.log('No pages has invisible characters.');
	}
}

if (import.meta.main) {
	await runTask('Clean/invisibleCharacter', cleanInvisibleCharacters);
}
