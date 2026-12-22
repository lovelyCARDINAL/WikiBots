import { appendFile } from 'node:fs/promises';
import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { QUERY_VALIDATION_KEY, READ_MAX_ATTEMPTS } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess, safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import {
	ADMIN_NOTICE_BOARD,
	ALLNOTICE_CUSTOM_TITLE,
	ANNOUNCEMENT_PREFIX,
	classifyDiscussingProposals,
	classifyRightsApplications,
	collectAdminNotices,
	collectAnnouncements,
	collectRecentArchiveProposals,
	DEFAULT_ANNOUNCE_SKIN,
	FAILED_PROPOSAL_WINDOW_DAYS,
	getAllnoticeTargetTitle,
	getEditSummaryForSkin,
	getReportTitleForSkin,
	normalizeAnnounceSkin,
	parseCustomConfig,
	PASSED_PROPOSAL_WINDOW_DAYS,
	PROPOSAL_DISCUSSING_PREFIX,
	PROPOSAL_FAILED_PREFIX,
	PROPOSAL_PASSED_PREFIX,
	renderAllnoticeForSkin,
	RIGHTS_BOARD_TITLE,
	type AnnounceSkin,
	type DiscussionToolsItem,
	type NoticeItems,
	type ParseSection,
	type ProposalPageInput,
} from './lib/announce-deploy.ts';

interface AllPagesResponse {
	warnings?: Record<string, unknown>;
	query?: {
		allpages?: Array<{ title: string }>;
	};
}

interface PageRevisionItem {
	title: string;
	missing?: boolean;
	revisions?: Array<{
		revid?: number;
		slots?: {
			main?: {
				content?: string;
			};
		};
	}>;
}

interface PageRevisionResponse {
	warnings?: Record<string, unknown>;
	query?: {
		normalized?: Array<{ from: string; to: string }>;
		pages?: PageRevisionItem[];
	};
}

interface DiscussionToolsResponse {
	warnings?: Record<string, unknown>;
	discussiontoolspageinfo?: {
		threaditemshtml?: DiscussionToolsItem[];
	};
}

interface ParseSectionsResponse {
	warnings?: Record<string, unknown>;
	parse?: {
		sections?: ParseSection[];
	};
}

interface EditResponse {
	edit?: {
		result?: string;
		oldrevid?: number;
		newrevid?: number;
		nochange?: boolean;
	};
}

export function resolveAnnounceSkin(
	args: readonly string[] = process.argv.slice(2),
	envSkin = process.env.ANNOUNCE_SKIN,
): AnnounceSkin {
	let cliSkin: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === '--skin') {
			const next = args[index + 1];
			if (!next || next.startsWith('-')) {
				throw new Error('用法：announce-deploy [moeskin|vector2022] 或 --skin <skin>');
			}
			cliSkin = next;
			index++;
		} else if (arg.startsWith('--skin=')) {
			cliSkin = arg.slice('--skin='.length);
		} else if (arg.startsWith('-')) {
			throw new Error(`不支持的参数：${arg}（仅支持 skin 参数，如 moeskin 或 vector2022）`);
		} else if (cliSkin === undefined) {
			cliSkin = arg;
		} else {
			throw new Error(`多余的参数：${arg}（仅支持单个 skin 参数）`);
		}
	}

	return normalizeAnnounceSkin(cliSkin ?? envSkin);
}

function checkApiWarnings(data: { warnings?: Record<string, unknown> }, label: string): void {
	if (!data.warnings || typeof data.warnings !== 'object') {
		return;
	}
	console.warn(`${label}收到 API 警告:`, data.warnings);
	if ('result' in data.warnings) {
		throw new Error(`${label}返回结果被 MediaWiki 截断（warnings.result），已中止以避免残缺数据覆写`);
	}
}

async function readNonRedirectTitles(api: MediaWikiApi, namespace: number, prefix: string): Promise<string[]> {
	const titles: string[] = [];
	const label = `读取前缀 ${prefix} 页面列表`;
	for await (const data of paginate<AllPagesResponse>(api, {
		action: 'query',
		list: 'allpages',
		apnamespace: namespace,
		apprefix: prefix,
		apfilterredir: 'nonredirects',
		aplimit: 500,
		formatversion: 2,
		maxlag: 5,
	}, {
		retry: READ_MAX_ATTEMPTS,
		customEnv: { [QUERY_VALIDATION_KEY]: label },
	})) {
		checkApiWarnings(data, label);
		if (!Array.isArray(data.query?.allpages)) {
			throw new Error(`${label}失败：响应缺少 query.allpages 数组`);
		}
		for (const page of data.query.allpages) {
			if (page.title) {
				titles.push(page.title);
			}
		}
	}
	return titles;
}

async function readPagesContent(
	api: MediaWikiApi,
	titles: readonly string[],
): Promise<Map<string, { missing: boolean; revid?: number; content: string }>> {
	const result = new Map<string, { missing: boolean; revid?: number; content: string }>();
	for (let index = 0; index < titles.length; index += 20) {
		const batch = titles.slice(index, index + 20);
		const label = `读取页面内容（${batch.length} 页）`;
		const normalized = new Map<string, string>();
		const byTitle = new Map<string, PageRevisionItem>();

		for await (const data of paginate<PageRevisionResponse>(api, {
			action: 'query',
			prop: 'revisions',
			titles: batch,
			rvprop: 'ids|content',
			rvslots: 'main',
			formatversion: 2,
			maxlag: 5,
		}, {
			retry: READ_MAX_ATTEMPTS,
			customEnv: { [QUERY_VALIDATION_KEY]: label },
		})) {
			checkApiWarnings(data, label);
			if (!Array.isArray(data.query?.pages)) {
				throw new Error(`${label}失败：响应缺少 query.pages 数组`);
			}
			for (const entry of data.query.normalized ?? []) {
				normalized.set(entry.from, entry.to);
			}
			for (const page of data.query.pages) {
				const key = page.title.replaceAll('_', ' ');
				const existing = byTitle.get(key);
				byTitle.set(key, existing
					? {
						...existing,
						...page,
						revisions: page.revisions?.length ? page.revisions : existing.revisions,
					}
					: page);
			}
		}

		for (const requestedTitle of batch) {
			const resolved = (normalized.get(requestedTitle) ?? requestedTitle).replaceAll('_', ' ');
			const page = byTitle.get(resolved);
			if (!page) {
				throw new Error(`${label}失败：响应中缺少页面 ${resolved}`);
			}
			if (page.missing) {
				result.set(requestedTitle.replaceAll('_', ' '), {
					missing: true,
					content: '',
				});
				continue;
			}
			const rev = page.revisions?.[0];
			const content = rev?.slots?.main?.content;
			if (typeof rev?.revid !== 'number' || typeof content !== 'string') {
				throw new Error(`${label}失败：页面 ${resolved} 缺少有效修订版本或正文内容`);
			}
			result.set(requestedTitle.replaceAll('_', ' '), {
				missing: false,
				revid: rev.revid,
				content,
			});
		}
	}
	return result;
}

async function readAdminNoticeThreads(api: MediaWikiApi): Promise<DiscussionToolsItem[]> {
	const label = `读取 ${ADMIN_NOTICE_BOARD} 讨论串`;
	const { data } = await api.post<DiscussionToolsResponse>({
		action: 'discussiontoolspageinfo',
		page: ADMIN_NOTICE_BOARD,
		prop: 'threaditemshtml',
		formatversion: 2,
		maxlag: 5,
	}, { retry: READ_MAX_ATTEMPTS });
	checkApiWarnings(data, label);
	if (!Array.isArray(data.discussiontoolspageinfo?.threaditemshtml)) {
		throw new Error(`${label}失败：响应缺少 threaditemshtml 数组`);
	}
	return data.discussiontoolspageinfo.threaditemshtml;
}

async function readRightsSections(api: MediaWikiApi): Promise<ParseSection[]> {
	const label = `读取 ${RIGHTS_BOARD_TITLE} 章节`;
	const { data } = await api.post<ParseSectionsResponse>({
		action: 'parse',
		page: RIGHTS_BOARD_TITLE,
		prop: 'sections',
		formatversion: 2,
		maxlag: 5,
	}, { retry: READ_MAX_ATTEMPTS });
	checkApiWarnings(data, label);
	if (!Array.isArray(data.parse?.sections)) {
		throw new Error(`${label}失败：响应缺少 parse.sections 数组`);
	}
	return data.parse.sections;
}

function reportPage(title: string): string {
	const url = new URL('/index.php', 'https://mzh.moegirl.org.cn');
	url.searchParams.set('title', title.replaceAll(' ', '_'));
	const label = title.replaceAll(/[!-/:-@[-`{-~]/gu, (char) => `&#${char.charCodeAt(0)};`);
	return `[${label}](<${url.href}>)`;
}

async function appendReport(lines: string[]): Promise<void> {
	const message = lines.join('\n');
	if (process.env.GITHUB_STEP_SUMMARY) {
		await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n\n`);
	}
	if (process.env.ACTIONS_REPORT) {
		try {
			await appendFile(process.env.ACTIONS_REPORT, `${message}\n\n`);
		} catch {
			console.warn('无法写入备用部署报告，请查看运行汇总。');
		}
	}
}

export async function buildAllnoticeBotContent(
	api: MediaWikiApi,
	skin: AnnounceSkin = DEFAULT_ANNOUNCE_SKIN,
	nowMs = Date.now(),
): Promise<{
	targetTitle: string;
	nextContent: string;
	currentContent: string;
	currentRevId?: number;
	items: NoticeItems;
}> {
	const targetTitle = getAllnoticeTargetTitle(skin);
	const [
		announcementTitles,
		discussingTitles,
		passedTitles,
		failedTitles,
		adminNoticeThreads,
		rightsSections,
		basePages,
	] = await Promise.all([
		readNonRedirectTitles(api, 4, ANNOUNCEMENT_PREFIX.replace(/^萌娘百科:/, '')),
		readNonRedirectTitles(api, 5, PROPOSAL_DISCUSSING_PREFIX.replace(/^萌娘百科 talk:/, '')),
		readNonRedirectTitles(api, 5, PROPOSAL_PASSED_PREFIX.replace(/^萌娘百科 talk:/, '')),
		readNonRedirectTitles(api, 5, PROPOSAL_FAILED_PREFIX.replace(/^萌娘百科 talk:/, '')),
		readAdminNoticeThreads(api),
		readRightsSections(api),
		readPagesContent(api, [targetTitle, ALLNOTICE_CUSTOM_TITLE, RIGHTS_BOARD_TITLE]),
	]);

	const discussingProposalMap = discussingTitles.length
		? await readPagesContent(api, discussingTitles)
		: new Map<string, { missing: boolean; revid?: number; content: string }>();

	const discussingPages: ProposalPageInput[] = [];
	for (const rawTitle of discussingTitles) {
		const title = rawTitle.replaceAll('_', ' ');
		const page = discussingProposalMap.get(title);
		if (page && !page.missing) {
			discussingPages.push({ title, content: page.content });
		}
	}

	const customPage = basePages.get(ALLNOTICE_CUSTOM_TITLE);
	const custom = parseCustomConfig(customPage?.missing ? undefined : customPage?.content);
	const { pinnedAnnouncements, newAnnouncements } = collectAnnouncements(announcementTitles, custom, nowMs);
	const newNotices = collectAdminNotices(adminNoticeThreads, nowMs);
	const proposalState = classifyDiscussingProposals(discussingPages, nowMs);
	const rightsPage = basePages.get(RIGHTS_BOARD_TITLE.replaceAll('_', ' '));
	if (!rightsPage || rightsPage.missing) {
		throw new Error(`读取 ${RIGHTS_BOARD_TITLE} 失败：页面缺失或无内容，已中止以避免清空权限申请列表`);
	}
	const rightsState = classifyRightsApplications(rightsPage.content, nowMs, rightsSections);

	const items: NoticeItems = {
		pinnedAnnouncements,
		newAnnouncements,
		newNotices,
		discussing: [...proposalState.discussing, ...rightsState.discussing],
		voting: [...proposalState.voting, ...rightsState.voting],
		voted: [...proposalState.voted, ...rightsState.voted],
		passedRecently: collectRecentArchiveProposals(
			passedTitles,
			PROPOSAL_PASSED_PREFIX,
			PASSED_PROPOSAL_WINDOW_DAYS,
			nowMs,
		),
		failedRecently: collectRecentArchiveProposals(
			failedTitles,
			PROPOSAL_FAILED_PREFIX,
			FAILED_PROPOSAL_WINDOW_DAYS,
			nowMs,
		),
	};

	const botPage = basePages.get(targetTitle);
	if (!botPage || botPage.missing || botPage.revid === undefined) {
		throw new Error(`目标页面 ${targetTitle} 不存在或缺少有效版本（baserevid），已中止以避免误覆盖`);
	}
	const currentContent = botPage.content;
	return {
		targetTitle,
		nextContent: renderAllnoticeForSkin(skin, items, custom, currentContent),
		currentContent,
		currentRevId: botPage.revid,
		items,
	};
}

async function main(): Promise<void> {
	let reportStarted = false;
	try {
		const skin = resolveAnnounceSkin();
		const targetTitle = getAllnoticeTargetTitle(skin);
		const summary = getEditSummaryForSkin(skin);
		reportStarted = true;
		await appendReport([
			`## ${getReportTitleForSkin(skin)}`,
			'',
			`- 目标皮肤：\`${skin}\``,
			`- 目标页面：zh · ${reportPage(targetTitle)}`,
			`- 编辑摘要：\`${summary}\``,
		]);

		const api = await createAndLogin('zh', 'abot');
		const { nextContent, currentContent, currentRevId, items } = await buildAllnoticeBotContent(api, skin);

		const counts = {
			pinnedAnnouncements: items.pinnedAnnouncements.length,
			newAnnouncements: items.newAnnouncements.length,
			newNotices: items.newNotices.length,
			discussing: items.discussing.length,
			voting: items.voting.length,
			voted: items.voted.length,
			passedRecently: items.passedRecently.length,
			failedRecently: items.failedRecently.length,
		};
		console.info(`公告汇总 (${skin} -> ${targetTitle}):`, counts);

		await appendReport([
			'### 公告汇总',
			'',
			`- 置顶公告：${counts.pinnedAnnouncements}`,
			`- 7日内新公告：${counts.newAnnouncements}`,
			`- 7日内新通告：${counts.newNotices}`,
			`- 讨论中事项：${counts.discussing}`,
			`- 投票中事项：${counts.voting}`,
			`- 已结束投票：${counts.voted}`,
			`- 最近已通过提案：${counts.passedRecently}`,
			`- 最近未通过提案：${counts.failedRecently}`,
		]);

		if (currentContent.trimEnd() === nextContent.trimEnd()) {
			console.info(`${targetTitle} 无变动，跳过更新。`);
			await appendReport(['### 部署结果', '', '内容无变动，跳过更新。']);
			return;
		}

		const result = await safePostWithToken<EditResponse>(api, 'csrf', {
			action: 'edit',
			title: targetTitle,
			text: nextContent,
			summary,
			tags: 'Bot',
			bot: true,
			notminor: true,
			watchlist: 'nochange',
			baserevid: currentRevId,
		}, {
			retry: 20,
			required: true,
		});

		if (!result) {
			throw new Error(`写入 ${targetTitle} 失败或因页面保护被跳过，请检查运行日志`);
		}

		assertEditSuccess(result.data);
		const { edit } = result.data;
		const revDetail = edit?.newrevid
			? `（版本：${edit.oldrevid ?? currentRevId ?? '新建'} → ${edit.newrevid}）`
			: '';
		console.info(`已更新 ${targetTitle}${revDetail}`);
		await appendReport([
			'### 部署结果',
			'',
			edit?.nochange
				? 'Wiki 返回内容无变动。'
				: `已更新 ${reportPage(targetTitle)}${revDetail}。`,
			'',
			'<details>',
			'<summary>生成 Wikitext 内容</summary>',
			'',
			'````wikitext',
			nextContent,
			'````',
			'',
			'</details>',
		]);
	} catch (error) {
		await appendReport([
			...reportStarted ? [] : ['## 公告部署报告', ''],
			'### 部署失败',
			'',
			error instanceof Error ? error.message : String(error),
			'',
			'部署未完成，请查看本次运行日志。',
		]);
		throw error;
	}
}

if (import.meta.main) {
	await runTask('Announce/deploy', main);
}
