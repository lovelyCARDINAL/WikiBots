import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { fetchReadableRevisionPages } from '#lib/api/readableRevisions.ts';
import { postWithTokenOrSkipProtected, safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { elapsedDays, elapsedMinutes, isUtcSunday } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { markTaskIncomplete, warnWriteDependency } from '#lib/runtime/wikiWriteSummary.ts';

const PAGE_MAP: Record<string, { content: string; summary: string }> = {
	'Draft:沙盒': {
		content: '<noinclude><!-- 请勿删除此行 -->{{沙盒顶部}}<!-- 请勿删除此行 --></noinclude>\n== 请在这行文字底下开始测试 ==',
		summary: '沙盒清理作业。若想保留较长时间，可在[[Special:MyPage/Sandbox|个人沙盒]]进行测试，或查阅页面历史并再次编辑本页。',
	},
	'Template:沙盒': {
		content: '<noinclude><!-- 请勿删除此行 -->{{帮助导航}}{{沙盒顶部}} __EXPECTUNUSEDTEMPLATE__ <!-- 请勿删除此行 --></noinclude>',
		summary: '沙盒清理作业。若想保留较长时间，可在[[Special:MyPage/Sandbox|个人沙盒]]进行测试，或查阅页面历史并再次编辑本页。',
	},
	'Draft:沙盒/styles.css': {
		content: '._addText { content: "<!-- 请勿删除此行 -->{{沙盒顶部}}<!-- 请勿删除此行 -->" }',
		summary: '沙盒清理作业。如有需要请查阅页面历史并再次编辑本页。',
	},
	'Template:沙盒/styles.css': {
		content: '._addText { content: "<!-- 请勿删除此行 -->{{沙盒顶部}}[[Category:在模板命名空间下的CSS页面]]<!-- 请勿删除此行 -->" }',
		summary: '沙盒清理作业。如有需要请查阅页面历史并再次编辑本页。',
	},
	'Module:Sandbox': {
		content: '',
		summary: '沙盒清理作业。如有长期测试需要请创建以「Module:Sandbox/您的用户名」命名的子页面。',
	},
};

function pageEdit(api: MediaWikiApi, title: string, recreating = false) {
	const write = recreating ? postWithTokenOrSkipProtected : safePostWithToken;
	return write(api, 'csrf', {
		action: 'edit',
		title,
		text: PAGE_MAP[title].content,
		notminor: true,
		bot: true,
		tags: 'Bot',
		summary: PAGE_MAP[title].summary,
		watchlist: 'nochange',
	}, {
		retry: 50,
	});
}

function readSandboxRevisionCounts(api: MediaWikiApi) {
	const sandboxTitles = ['Draft:沙盒', 'Template:沙盒'];
	return mapLimit(sandboxTitles, 2, async (title) => {
		const { data } = await api.post<{
			query?: { pages?: Array<{ revisions?: Array<unknown> }> };
		}>({
			prop: 'revisions',
			titles: title,
			rvprop: '',
			rvlimit: 'max',
		}, {
			retry: 15,
		});
		const page = data.query?.pages?.[0];
		if (!page) {
			throw new Error(`Missing revision count response for ${title}`);
		}
		const count = page.revisions?.length ?? 0;
		console.info(`${title} has ${count} revisions.`);
		return { title, count };
	});
}

async function readStaleSandboxSubpages(api: MediaWikiApi): Promise<Array<[string, string]>> {
	const prefix = ['沙盒/', 'Sandbox/'];
	return (await mapLimit(prefix, 2, async (gapprefix) => {
		const result: Array<[string, string]> = [];
		for await (const data of paginate<{
			query?: { pages?: Array<{ title: string; revisions?: Array<{ timestamp?: string }> }> };
		}>(api, {
			prop: 'revisions',
			generator: 'allpages',
			rvprop: 'timestamp',
			gapprefix,
			gapnamespace: '10',
			gaplimit: 'max',
		})) {
			for (const { title, revisions } of data?.query?.pages ?? []) {
				const timestamp = revisions?.[0]?.timestamp;
				if (timestamp && elapsedDays(timestamp) > 90 && !Object.keys(PAGE_MAP).includes(title)) {
					result.push([title, timestamp]);
				}
			}
		}
		return result;
	})).flat();
}

async function resetOversizedSandboxes(
	api: MediaWikiApi,
	sandboxRevisions: Awaited<ReturnType<typeof readSandboxRevisionCounts>>,
	skippedTitles: Set<string>,
): Promise<void> {
	for (const { title, count } of sandboxRevisions) {
		if (count > 2000) {
			const deletion = await postWithTokenOrSkipProtected<{ delete?: { title?: string } }>(api, 'csrf', {
				action: 'delete',
				title,
				reason: '沙盒清理作业：删除并重建版本过多的公共沙盒。',
				tags: 'Bot',
				watchlist: 'nochange',
			}, {
				retry: 50,
				confirm(data) {
					if (!data?.delete?.title) {
						throw new Error(`Could not confirm deletion of ${title}`);
					}
				},
			});
			if (!deletion) {
				warnWriteDependency(`重建 ${title}`, '原沙盒受保护，未删除。');
				skippedTitles.add(title);
				continue;
			}
			if (!await pageEdit(api, title, true)) {
				markTaskIncomplete(`恢复 ${title}`, '原沙盒已删除，重建被保护拒绝；请人工恢复。');
				skippedTitles.add(title);
			}
		}
	}
}

async function deleteStaleSandboxSubpages(api: MediaWikiApi, deletePages: Array<[string, string]>): Promise<void> {
	console.info(`There are ${deletePages.length} pages to delete.`);
	await mapLimit(deletePages, 5, async ([title, timestamp]) => {
		await safePostWithToken(api, 'csrf', {
			action: 'delete',
			title,
			reason: `沙盒清理作业：最后编辑时间 ${timestamp} 超过90日。如有需要请联系管理员恢复页面。`,
			tags: 'Bot',
			watchlist: 'nochange',
		}, {
			retry: 50,
		});
	});
}

export async function cleanSandboxes(api: MediaWikiApi): Promise<void> {
	const skippedTitles = new Set<string>();
	if (isUtcSunday()) {
		// Complete both lookups before any destructive operation.
		const sandboxRevisions = await readSandboxRevisionCounts(api);
		const deletePages = await readStaleSandboxSubpages(api);
		await resetOversizedSandboxes(api, sandboxRevisions, skippedTitles);
		await deleteStaleSandboxSubpages(api, deletePages);
	}

	const pages = await fetchReadableRevisionPages<{
		title: string;
		revisions?: Array<{ content?: string }>;
		protection?: Array<{ type: string; level: string }>;
		touched?: string;
	}>(api, {
		prop: 'revisions|info',
		titles: Object.keys(PAGE_MAP),
		rvprop: 'content',
		inprop: 'protection',
	}, {
		retry: 15,
	});

	await mapLimit(pages, 5, async ({ title, revisions, protection, touched }) => {
		if (skippedTitles.has(title)) {
			return;
		}
		if (!protection?.some((p) => p.type === 'move' && p.level === 'sysop')) {
			await safePostWithToken(api, 'csrf', {
				action: 'protect',
				title,
				protections: 'move=sysop',
				expiry: 'infinite',
				reason: '公共沙盒保护',
				tags: 'Bot',
				watchlist: 'nochange',
			}, {
				retry: 50,
			});
		}
		const content = revisions?.[0]?.content;
		if (content === undefined) {
			await pageEdit(api, title);
		} else if (PAGE_MAP[title].content !== content) {
			const minutesDiff = touched ? elapsedMinutes(touched) : 0;
			if (minutesDiff > 20) {
				await pageEdit(api, title);
			} else {
				console.log(`${title} was edited ${minutesDiff} minutes ago.`);
			}
		}
	});

}

if (import.meta.main) {
	await runTask('Clean/sandbox', async () => cleanSandboxes(await createAndLogin('zh', 'abot')));
}
