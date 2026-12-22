import { useParserConfig } from '#lib/config/parser/useParser.ts';
import type { TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

const Parser = useParserConfig('moegirl');

export const ALLNOTICE_BOT_TITLE = 'MediaWiki:Allnotice/bot';
export const MOESKIN_ALLNOTICE_TITLE = 'MediaWiki:Moeskin-allnotice';
export const ALLNOTICE_CUSTOM_TITLE = 'MediaWiki:Allnotice/bot/custom.json';
export const ANNOUNCEMENT_PREFIX = '萌娘百科:公告/';
export const ADMIN_NOTICE_BOARD = '萌娘百科:管理员通告版';
export const PROPOSAL_DISCUSSING_PREFIX = '萌娘百科 talk:提案/讨论中提案/';
export const PROPOSAL_PASSED_PREFIX = '萌娘百科 talk:提案/已通过提案/';
export const PROPOSAL_FAILED_PREFIX = '萌娘百科 talk:提案/未通过提案/';
export const RIGHTS_BOARD_TITLE = '萌娘百科_talk:讨论版/权限变更';
export const RIGHTS_BOARD_LINK_TITLE = '萌娘百科_talk:讨论版/权限变更';
export const EDIT_SUMMARY = '维护公告、提案和申请通告';

const CST_OFFSET_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;
const ANNOUNCEMENT_WINDOW_DAYS = 7;
const NOTICE_WINDOW_DAYS = 7;
const PASSED_PROPOSAL_WINDOW_DAYS = 7;
const FAILED_PROPOSAL_WINDOW_DAYS = 3;

const TRAILING_DATE_RE = /[（(](\d{4})\.(\d{1,2})\.(\d{1,2})[）)]\s*$/;
const RIGHTS_HEADING_RE = /^(行政员|用户查核员|监督员|管理员|界面管理员)申请\s*-\s*User:(.+)$/;
const INVALID_NOTICE_RE = /^【(?:已)?失效】/;

const COMMENT_BANNER = '<!--\n\n    机器人自动维护，请勿修改！！！\n\n-->';

export type AnnounceSkin = 'vector2022' | 'moeskin';
export const DEFAULT_ANNOUNCE_SKIN: AnnounceSkin = 'moeskin';

export type NoticeVoteState = 'discussing' | 'voting' | 'voted';

export interface AllnoticeCustomConfig {
	linkDisplayText?: Record<string, string>;
	announcementIntro?: string;
	announcementOutro?: string;
}

export interface DiscussionToolsItem {
	type?: string;
	headingLevel?: number | null;
	id?: string;
	html?: string;
	timestamp?: string;
	replies?: DiscussionToolsItem[];
}

export interface ParseSection {
	level?: string;
	line?: string;
	anchor?: string;
	linkAnchor?: string;
}

export interface ProposalPageInput {
	title: string;
	content: string;
}

export interface NoticeItems {
	pinnedAnnouncements: string[];
	newAnnouncements: string[];
	newNotices: string[];
	discussing: string[];
	voting: string[];
	voted: string[];
	passedRecently: string[];
	failedRecently: string[];
}

/**
 * Parse a trailing `(YYYY.MM.DD)` or `（YYYY.MM.DD）` title date into CST midnight UTC ms.
 */
export function parseTitleDateMs(title: string): number | null {
	const match = TRAILING_DATE_RE.exec(title);
	if (!match) {
		return null;
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const utcDate = new Date(Date.UTC(year, month - 1, day));
	if (
		utcDate.getUTCFullYear() !== year
		|| utcDate.getUTCMonth() !== month - 1
		|| utcDate.getUTCDate() !== day
	) {
		return null;
	}
	return utcDate.getTime() - CST_OFFSET_MS;
}

/**
 * Strip a trailing `(YYYY.MM.DD)` or `（YYYY.MM.DD）` suffix from a display title.
 */
export function stripTrailingDate(title: string): string {
	return title.replace(TRAILING_DATE_RE, '').trim();
}

/**
 * Check whether a CST-day-anchored title date falls within the active display window.
 */
export function isWithinTitleDateWindow(dateStartMs: number, windowDays: number, nowMs: number): boolean {
	return dateStartMs - nowMs <= DAY_MS && nowMs < dateStartMs + windowDays * DAY_MS;
}

/**
 * Decode common HTML entities produced in MediaWiki / DiscussionTools fragments.
 */
function decodeHtmlEntities(input: string): string {
	return input
		.replaceAll('&amp;', '&')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.replaceAll('&quot;', '"')
		.replaceAll('&#39;', "'")
		.replaceAll('&#039;', "'")
		.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)));
}

/**
 * Escape characters that would break a MediaWiki `[[target|label]]` link label.
 */
function sanitizeLinkLabel(label: string): string {
	return label.replaceAll('|', '{{!}}').replaceAll('[[', '').replaceAll(']]', '').trim();
}

/**
 * Parse `MediaWiki:Allnotice/bot/custom.json` safely, ignoring unexpected types.
 */
export function parseCustomConfig(rawContent: string | undefined): AllnoticeCustomConfig {
	if (!rawContent?.trim()) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawContent);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		return {};
	}
	const record = parsed as Record<string, unknown>;
	const linkDisplayText: Record<string, string> = {};
	if (record.linkDisplayText && typeof record.linkDisplayText === 'object' && !Array.isArray(record.linkDisplayText)) {
		for (const [key, value] of Object.entries(record.linkDisplayText)) {
			if (typeof value === 'string' && value.trim()) {
				linkDisplayText[key] = value.trim();
			}
		}
	}
	return {
		linkDisplayText,
		announcementIntro: typeof record.announcementIntro === 'string' ? record.announcementIntro : '',
		announcementOutro: typeof record.announcementOutro === 'string' ? record.announcementOutro : '',
	};
}

/**
 * Classify `萌娘百科:公告/` subpages into pinned and 7-day-new announcement links.
 */
export function collectAnnouncements(
	titles: readonly string[],
	custom: AllnoticeCustomConfig,
	nowMs: number,
): { pinnedAnnouncements: string[]; newAnnouncements: string[] } {
	const pinned: Array<{ dateMs: number; title: string; link: string }> = [];
	const recent: Array<{ dateMs: number; title: string; link: string }> = [];

	for (const rawTitle of titles) {
		const title = rawTitle.replaceAll('_', ' ');
		if (!title.startsWith(ANNOUNCEMENT_PREFIX)) {
			continue;
		}
		const subTitle = title.slice(ANNOUNCEMENT_PREFIX.length);
		if (!subTitle) {
			continue;
		}
		const dateMs = parseTitleDateMs(subTitle);
		const customLabel = custom.linkDisplayText?.[title] ?? custom.linkDisplayText?.[rawTitle];
		const label = sanitizeLinkLabel(customLabel || stripTrailingDate(subTitle));
		const link = `[[${title}#|${label}]]`;

		if (subTitle.startsWith('【置顶】')) {
			pinned.push({ dateMs: dateMs ?? Number.MAX_SAFE_INTEGER, title, link });
		} else if (dateMs !== null && isWithinTitleDateWindow(dateMs, ANNOUNCEMENT_WINDOW_DAYS, nowMs)) {
			recent.push({ dateMs, title, link });
		}
	}

	const byDateThenTitle = (a: { dateMs: number; title: string }, b: { dateMs: number; title: string }) => a.dateMs - b.dateMs || a.title.localeCompare(b.title);
	pinned.sort(byDateThenTitle);
	recent.sort(byDateThenTitle);

	return {
		pinnedAnnouncements: pinned.map((item) => item.link),
		newAnnouncements: recent.map((item) => item.link),
	};
}

function collectLatestTimestampMs(items: readonly DiscussionToolsItem[] | undefined): number | null {
	if (!items?.length) {
		return null;
	}
	let maxMs: number | null = null;
	const stack = [...items];
	while (stack.length) {
		const current = stack.pop();
		if (!current) {
			continue;
		}
		if (current.timestamp) {
			const parsed = Date.parse(current.timestamp);
			if (Number.isFinite(parsed) && (maxMs === null || parsed > maxMs)) {
				maxMs = parsed;
			}
		}
		if (current.replies?.length) {
			stack.push(...current.replies);
		}
	}
	return maxMs;
}

/**
 * Extract active (7-day) notices from `萌娘百科:管理员通告版` DiscussionTools thread items.
 */
export function collectAdminNotices(
	threads: readonly DiscussionToolsItem[],
	nowMs: number,
): string[] {
	const links: string[] = [];
	for (const thread of threads) {
		if (thread.type !== 'heading' || thread.headingLevel !== 2 || !thread.id || !thread.html) {
			continue;
		}
		const headingText = decodeHtmlEntities(thread.html.replace(/<[^>]*>/g, '')).trim();
		if (!headingText || INVALID_NOTICE_RE.test(headingText)) {
			continue;
		}
		const latestMs = collectLatestTimestampMs(thread.replies);
		if (latestMs === null || nowMs - latestMs >= NOTICE_WINDOW_DAYS * DAY_MS) {
			continue;
		}
		const label = sanitizeLinkLabel(stripTrailingDate(headingText));
		links.push(`[[${ADMIN_NOTICE_BOARD}#${thread.id}|${label}]]`);
	}
	return links;
}

function normalizeTemplateTitle(name: string): string {
	return Parser.normalizeTitle(name, 10).title;
}

function hasTemplate(root: WikiToken, templateTitle: string): boolean {
	const target = normalizeTemplateTitle(templateTitle);
	return root.querySelectorAll<TranscludeToken>('template').some(
		(tpl) => normalizeTemplateTitle(tpl.name) === target,
	);
}

/**
 * Determine vote state from `{{投票/safety}}` (or substituted `{{投票}}`) inside parsed wikitext.
 * Matches `Widget:Vote`: integer `days` (default 7) added to `UTCStartTime` in UTC seconds.
 */
export function detectVoteState(root: WikiToken, nowMs: number): NoticeVoteState {
	for (const tpl of root.querySelectorAll<TranscludeToken>('template')) {
		const normalized = normalizeTemplateTitle(tpl.name);
		if (normalized !== 'Template:投票/safety' && normalized !== 'Template:投票') {
			continue;
		}
		const rawStart = tpl.getValue('UTCStartTime')?.trim();
		if (!rawStart) {
			continue;
		}
		const startSec = Number(rawStart);
		const rawDays = tpl.getValue('days')?.trim();
		const days = rawDays ? Number(rawDays) : 7;
		if (!Number.isFinite(startSec) || startSec <= 0 || !Number.isInteger(days) || days <= 0) {
			continue;
		}
		const endMs = startSec * 1_000 + days * DAY_MS;
		return nowMs < endMs ? 'voting' : 'voted';
	}
	return 'discussing';
}

/**
 * Classify active proposals under `萌娘百科 talk:提案/讨论中提案/`.
 */
export function classifyDiscussingProposals(
	pages: readonly ProposalPageInput[],
	nowMs: number,
): Pick<NoticeItems, 'discussing' | 'voting' | 'voted'> {
	const discussing: string[] = [];
	const voting: string[] = [];
	const voted: string[] = [];

	const sorted = [...pages].sort((a, b) => a.title.localeCompare(b.title));
	for (const page of sorted) {
		const title = page.title.replaceAll('_', ' ');
		if (!title.startsWith(PROPOSAL_DISCUSSING_PREFIX)) {
			continue;
		}
		const shortTitle = title.slice(PROPOSAL_DISCUSSING_PREFIX.length);
		if (!shortTitle) {
			continue;
		}
		const root = Parser.parse(page.content);
		if (hasTemplate(root, 'Template:被驳回提案')) {
			continue;
		}
		const state = detectVoteState(root, nowMs);
		const label = sanitizeLinkLabel(shortTitle);
		if (state === 'discussing') {
			discussing.push(`[[${title}#|${label}]]`);
		} else if (state === 'voting') {
			voting.push(`[[${title}#|${label}]]`);
		} else {
			voted.push(`[[${title}|${label}]]`);
		}
	}

	return { discussing, voting, voted };
}

/**
 * Collect recently passed (7d) or failed (3d) proposals from their dated subpages.
 */
export function collectRecentArchiveProposals(
	titles: readonly string[],
	prefix: string,
	windowDays: number,
	nowMs: number,
): string[] {
	const items: Array<{ dateMs: number; title: string; link: string }> = [];
	for (const rawTitle of titles) {
		const title = rawTitle.replaceAll('_', ' ');
		if (!title.startsWith(prefix)) {
			continue;
		}
		const subTitle = title.slice(prefix.length);
		const dateMs = parseTitleDateMs(subTitle);
		if (dateMs === null || !isWithinTitleDateWindow(dateMs, windowDays, nowMs)) {
			continue;
		}
		const label = sanitizeLinkLabel(stripTrailingDate(subTitle));
		items.push({ dateMs, title, link: `[[${title}|${label}]]` });
	}
	items.sort((a, b) => a.dateMs - b.dateMs || a.title.localeCompare(b.title));
	return items.map((item) => item.link);
}

/**
 * Classify active rights applications in `萌娘百科_talk:讨论版/权限变更`.
 *
 * State precedence per section:
 * 1. `{{Saved}}` -> archived, skipped
 * 2. `{{MarkAsResolved}}` -> `voted` (covers concluded/withdrawn/rejected threads with or without a vote template)
 * 3. `{{投票/safety}}` / `{{投票}}` -> `voting` or `voted` based on `UTCStartTime + days`
 * 4. Otherwise -> `discussing`
 */
export function classifyRightsApplications(
	wikitext: string,
	nowMs: number,
	parseSections: readonly ParseSection[] = [],
): Pick<NoticeItems, 'discussing' | 'voting' | 'voted'> {
	const discussing: string[] = [];
	const voting: string[] = [];
	const voted: string[] = [];

	const root = Parser.parse(wikitext);
	const level2ParseSections = parseSections.filter((section) => section.level === '2');
	let level2Index = 0;

	for (const section of root.sections() ?? []) {
		const heading = section.querySelector('heading');
		if (!heading || heading.level !== 2) {
			continue;
		}
		const parseSection = level2ParseSections[level2Index];
		level2Index++;

		const headingText = heading.innerText.trim();
		const match = RIGHTS_HEADING_RE.exec(headingText);
		if (!match) {
			continue;
		}
		const role = match[1];
		const applicant = match[2].replaceAll('_', ' ').trim();
		if (!applicant) {
			continue;
		}

		const sectionRoot = Parser.parse(String(section));
		if (hasTemplate(sectionRoot, 'Template:Saved')) {
			continue;
		}

		const anchor = parseSection?.linkAnchor || parseSection?.anchor || heading.id;
		const link = `[[${RIGHTS_BOARD_LINK_TITLE}#${anchor}|${sanitizeLinkLabel(`${applicant}的${role}申请`)}]]`;

		const state: NoticeVoteState = hasTemplate(sectionRoot, 'Template:MarkAsResolved')
			? 'voted'
			: detectVoteState(sectionRoot, nowMs);

		if (state === 'discussing') {
			discussing.push(link);
		} else if (state === 'voting') {
			voting.push(link);
		} else {
			voted.push(link);
		}
	}

	return { discussing, voting, voted };
}

/**
 * Normalize and validate a requested skin name.
 */
export function normalizeAnnounceSkin(rawSkin?: string): AnnounceSkin {
	const normalized = rawSkin?.trim().toLowerCase();
	if (!normalized) {
		return DEFAULT_ANNOUNCE_SKIN;
	}
	if (normalized === 'vector2022' || normalized === 'moeskin') {
		return normalized;
	}
	throw new Error(`不支持的 skin 参数：${rawSkin}（仅支持 moeskin 或 vector2022）`);
}

/**
 * Resolve the edit summary for a skin.
 */
export function getEditSummaryForSkin(skin: AnnounceSkin): string {
	switch (skin) {
		case 'vector2022':
			return `${EDIT_SUMMARY}（备用）`;
		case 'moeskin':
			return `${EDIT_SUMMARY}（测试）`;
	}
}

/**
 * Resolve the Markdown report title for a skin.
 */
export function getReportTitleForSkin(skin: AnnounceSkin): string {
	switch (skin) {
		case 'vector2022':
			return 'Vector2022公告备用部署报告';
		case 'moeskin':
			return 'Moeskin公告测试部署报告';
	}
}

/**
 * Resolve the target MediaWiki notice page for a skin.
 */
export function getAllnoticeTargetTitle(skin: AnnounceSkin): string {
	switch (skin) {
		case 'vector2022':
			return ALLNOTICE_BOT_TITLE;
		case 'moeskin':
			return MOESKIN_ALLNOTICE_TITLE;
	}
}

type MoeskinGroupKey = 'discussing' | 'voting' | 'voted';

const MOESKIN_GROUPS: ReadonlyArray<{ key: MoeskinGroupKey; heading: string }> = [
	{ key: 'discussing', heading: '讨论中事项' },
	{ key: 'voting', heading: '投票中事项' },
	{ key: 'voted', heading: '已结束投票' },
];

function stripHtmlComments(html: string): string {
	return html.replace(/<!--[\s\S]*?-->/g, '');
}

function extractLiLines(html: string): string[] {
	return stripHtmlComments(html).match(/<li>[\s\S]*?<\/li>/g)?.map((line) => line.trim()) ?? [];
}

function extractWikilinkTarget(liHtml: string): string | null {
	const match = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/.exec(liHtml);
	return match ? match[1].trim() : null;
}

function normalizeMoeskinTargetKey(rawTarget: string): string {
	const hashIndex = rawTarget.indexOf('#');
	const rawPage = (hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex)).replaceAll('_', ' ').trim();
	const rawFragment = (hashIndex === -1 ? '' : rawTarget.slice(hashIndex + 1)).replaceAll('_', ' ').trim();
	let normalizedPage: string;
	try {
		normalizedPage = Parser.normalizeTitle(rawPage).title;
	} catch {
		normalizedPage = rawPage.replaceAll(' ', '_');
	}
	const fragment = !rawFragment || rawFragment.toLowerCase() === 'mw-page-base' ? '' : rawFragment;
	return fragment ? `${normalizedPage}#${fragment}` : normalizedPage;
}

function isAdminNoticeKey(key: string): boolean {
	return key.startsWith('Project:管理员通告版#h-');
}

function isBotTrackedTopNoticeKey(key: string): boolean {
	if (
		key.startsWith('Project_talk:提案/讨论中提案/')
		|| key.startsWith('Project_talk:提案/已通过提案/')
		|| key.startsWith('Project_talk:提案/未通过提案/')
	) {
		return true;
	}
	const rightsPrefix = 'Project_talk:讨论版/权限变更#';
	if (key.startsWith(rightsPrefix)) {
		return RIGHTS_HEADING_RE.test(key.slice(rightsPrefix.length));
	}
	return false;
}

function toMoeskinLi(wikilink: string, custom: AllnoticeCustomConfig): string {
	const match = /^\[\[([^\]|]+)\|([^\]]*)\]\]$/.exec(wikilink.trim());
	if (!match) {
		return `<li>${wikilink.trim()}</li>`;
	}
	const rawTarget = match[1].trim();
	const rawLabel = match[2];
	const hashIndex = rawTarget.indexOf('#');
	const rawPage = (hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex)).trim();
	const rawFragment = (hashIndex === -1 ? '' : rawTarget.slice(hashIndex + 1)).trim();
	const normalizedSpacePage = rawPage.replaceAll('_', ' ');
	const customLabel = custom.linkDisplayText?.[normalizedSpacePage] ?? custom.linkDisplayText?.[rawPage];
	const label = customLabel ? sanitizeLinkLabel(customLabel) : rawLabel;
	const resolvedTarget = rawFragment ? `${rawPage}#${rawFragment}` : rawPage;
	return `<li>[[${resolvedTarget}|${label}]]</li>`;
}

interface ParsedMoeskinCommentBlock {
	raw: string;
	groups: Set<MoeskinGroupKey>;
	groupDivs: Partial<Record<MoeskinGroupKey, string>>;
}

interface ParsedMoeskinContent {
	leadingPrefix: string;
	existingAnnouncements: Array<{ key: string | null; li: string }>;
	existingNoticesByKey: Map<string, string>;
	existingTopNoticeLiByKey: Map<string, string>;
	manualGroupItems: Record<MoeskinGroupKey, string[]>;
	commentBlocks: ParsedMoeskinCommentBlock[];
}

function parseMoeskinContent(currentContent: string): ParsedMoeskinContent {
	const result: ParsedMoeskinContent = {
		leadingPrefix: '',
		existingAnnouncements: [],
		existingNoticesByKey: new Map(),
		existingTopNoticeLiByKey: new Map(),
		manualGroupItems: {
			discussing: [],
			voting: [],
			voted: [],
		},
		commentBlocks: [],
	};

	if (!currentContent.trim()) {
		return result;
	}

	const pinnedMarker = '<div id="topNotice-pinnedAnnouncement">';
	const pinnedIndex = currentContent.indexOf(pinnedMarker);
	const topNoticeMatch = /<div\s+id="topNotice"\s*>/.exec(currentContent);
	const topNoticeIndex = topNoticeMatch ? topNoticeMatch.index : -1;

	if (pinnedIndex > 0) {
		result.leadingPrefix = currentContent.slice(0, pinnedIndex);
	}

	if (pinnedIndex !== -1) {
		const pinnedEnd = topNoticeIndex !== -1 && topNoticeIndex > pinnedIndex ? topNoticeIndex : currentContent.length;
		const pinnedHtml = currentContent.slice(pinnedIndex, pinnedEnd);
		for (const li of extractLiLines(pinnedHtml)) {
			const target = extractWikilinkTarget(li);
			const key = target ? normalizeMoeskinTargetKey(target) : null;
			if (key && isAdminNoticeKey(key)) {
				result.existingNoticesByKey.set(key, li);
			} else {
				result.existingAnnouncements.push({ key, li });
			}
		}
	}

	if (topNoticeIndex !== -1 && topNoticeMatch) {
		const afterTopNotice = currentContent.slice(topNoticeIndex + topNoticeMatch[0].length);
		const footerMatch = /<hr\s*\/?>\s*<\/div>|<\/div>\s*__NOTOC__/.exec(afterTopNotice);
		const topNoticeBody = footerMatch ? afterTopNotice.slice(0, footerMatch.index) : afterTopNotice;

		const tokenRe = /<!--[\s\S]*?-->|<div\s+id="topNotice-(discussing|voting|voted)"\s*>[\s\S]*?<\/div>/g;
		for (const token of topNoticeBody.matchAll(tokenRe)) {
			const raw = token[0];
			if (raw.startsWith('<!--')) {
				const groups = new Set<MoeskinGroupKey>();
				const groupDivs: Partial<Record<MoeskinGroupKey, string>> = {};
				const divRe = /<div\s+id="topNotice-(discussing|voting|voted)"\s*>[\s\S]*?<\/div>/g;
				for (const divMatch of raw.matchAll(divRe)) {
					const group = divMatch[1] as MoeskinGroupKey;
					groups.add(group);
					groupDivs[group] = divMatch[0];
				}
				if (groups.size > 0) {
					result.commentBlocks.push({ raw, groups, groupDivs });
				}
			} else {
				const group = token[1] as MoeskinGroupKey;
				for (const li of extractLiLines(raw)) {
					const target = extractWikilinkTarget(li);
					const key = target ? normalizeMoeskinTargetKey(target) : null;
					if (key && isBotTrackedTopNoticeKey(key)) {
						result.existingTopNoticeLiByKey.set(key, li);
					} else {
						result.manualGroupItems[group].push(li);
					}
				}
			}
		}
	}

	return result;
}

/**
 * Render `MediaWiki:Moeskin-allnotice` wikitext preserving append-only announcements,
 * human-edited labels until expiry, and commented empty sections.
 */
export function renderMoeskinAllnotice(
	items: NoticeItems,
	custom: AllnoticeCustomConfig = {},
	currentContent = '',
): string {
	const parsed = parseMoeskinContent(currentContent);

	const announcementLis: string[] = parsed.existingAnnouncements.map((entry) => entry.li);
	const seenAnnouncementKeys = new Set<string>(
		parsed.existingAnnouncements.map((entry) => entry.key).filter((key): key is string => Boolean(key)),
	);

	for (const link of [...items.pinnedAnnouncements, ...items.newAnnouncements]) {
		const target = extractWikilinkTarget(link);
		if (!target) {
			continue;
		}
		const key = normalizeMoeskinTargetKey(target);
		if (seenAnnouncementKeys.has(key)) {
			continue;
		}
		seenAnnouncementKeys.add(key);
		announcementLis.push(toMoeskinLi(link, custom));
	}

	const noticeLis: string[] = [];
	const seenNoticeKeys = new Set<string>();
	for (const link of items.newNotices) {
		const target = extractWikilinkTarget(link);
		if (!target) {
			continue;
		}
		const key = normalizeMoeskinTargetKey(target);
		if (seenNoticeKeys.has(key)) {
			continue;
		}
		seenNoticeKeys.add(key);
		noticeLis.push(parsed.existingNoticesByKey.get(key) ?? toMoeskinLi(link, custom));
	}

	const pinnedLines = [...announcementLis, ...noticeLis];
	const pinnedBlock = `<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul>\n${pinnedLines.length ? `${pinnedLines.join('\n')}\n` : ''}</ul></div>`;

	const activeByGroup: Record<MoeskinGroupKey, string[]> = {
		discussing: items.discussing,
		voting: items.voting,
		voted: [...items.voted, ...items.passedRecently, ...items.failedRecently],
	};

	const resolvedGroupItems: Record<MoeskinGroupKey, string[]> = {
		discussing: [],
		voting: [],
		voted: [],
	};

	for (const { key: group } of MOESKIN_GROUPS) {
		const seen = new Set<string>();
		for (const link of activeByGroup[group]) {
			const target = extractWikilinkTarget(link);
			if (!target) {
				continue;
			}
			const normalizedKey = normalizeMoeskinTargetKey(target);
			if (seen.has(normalizedKey)) {
				continue;
			}
			seen.add(normalizedKey);
			resolvedGroupItems[group].push(parsed.existingTopNoticeLiByKey.get(normalizedKey) ?? toMoeskinLi(link, custom));
		}
		resolvedGroupItems[group].push(...parsed.manualGroupItems[group]);
	}

	const topNoticeBlocks: string[] = [];
	const handledGroups = new Set<MoeskinGroupKey>();

	for (const { key: group, heading } of MOESKIN_GROUPS) {
		if (handledGroups.has(group)) {
			continue;
		}
		const groupItems = resolvedGroupItems[group];
		if (groupItems.length > 0) {
			topNoticeBlocks.push(`<div id="topNotice-${group}"><h2>${heading}</h2><ul>\n${groupItems.join('\n')}\n</ul></div>`);
			continue;
		}

		const matchingComment = parsed.commentBlocks.find((block) => block.groups.has(group));
		if (matchingComment) {
			const allCommentGroupsEmpty = [...matchingComment.groups].every((g) => resolvedGroupItems[g].length === 0);
			if (allCommentGroupsEmpty) {
				topNoticeBlocks.push(matchingComment.raw);
				for (const g of matchingComment.groups) {
					handledGroups.add(g);
				}
				continue;
			}
			const existingDiv = matchingComment.groupDivs[group];
			if (existingDiv) {
				topNoticeBlocks.push(`<!--${existingDiv}-->`);
				continue;
			}
		}

		topNoticeBlocks.push(`<!--<div id="topNotice-${group}"><h2>${heading}</h2><ul>\n</ul></div>-->`);
	}

	return `${parsed.leadingPrefix}${pinnedBlock}\n<div id="topNotice">\n${topNoticeBlocks.join('\n')}\n<hr></div> __NOTOC__`;
}

/**
 * Render `MediaWiki:Allnotice/bot` wikitext from collected notice items.
 */
export function renderAllnoticeBot(
	items: NoticeItems,
	custom: AllnoticeCustomConfig = {},
): string {
	const announcementParts: string[] = [];
	if (items.pinnedAnnouncements.length) {
		announcementParts.push(`<span id="topNotice-pinnedAnnouncement">置顶公告：${items.pinnedAnnouncements.join(' {{!}} ')}</span>`);
	}
	if (items.newAnnouncements.length) {
		announcementParts.push(`<span id="topNotice-newAnnouncement">7日内新公告：${items.newAnnouncements.join(' {{!}} ')}</span>`);
	}
	const announcementInner = `${custom.announcementIntro ?? ''}${announcementParts.join(' {{!}} ')}${custom.announcementOutro ?? ''}`;

	const noticeInner = items.newNotices.length
		? `<span id="topNotice-newNotice">7日内新通告：${items.newNotices.join(' {{!}} ')}</span>`
		: '';

	const discussingInner = items.discussing.length
		? `${items.discussing.join('、')}正在讨论中，欢迎参与讨论！`
		: '';
	const votingInner = items.voting.length
		? `${items.voting.join('、')}正在投票中，欢迎前往投票！`
		: '';
	const votedInner = items.voted.length
		? `${items.voted.join('、')}投票已结束，点击查看结果！`
		: '';
	const passedInner = items.passedRecently.length
		? `${items.passedRecently.join('、')}最近已通过，欢迎关注！`
		: '';
	const failedInner = items.failedRecently.length
		? `${items.failedRecently.join('、')}最近未通过！`
		: '';

	return `${COMMENT_BANNER}<div>${announcementInner}</div><div>${noticeInner}</div><div id="topNotice" class="scrollDiv"><div id="topNotice-discussing">${discussingInner}</div><div id="topNotice-voting">${votingInner}</div><div id="topNotice-voted">${votedInner}</div><div id="topNotice-passedRecently">${passedInner}</div><div id="topNotice-failedRecently">${failedInner}</div></div>${COMMENT_BANNER}`;
}

/**
 * Render allnotice wikitext for the target skin.
 */
export function renderAllnoticeForSkin(
	skin: AnnounceSkin,
	items: NoticeItems,
	custom: AllnoticeCustomConfig = {},
	currentContent = '',
): string {
	switch (skin) {
		case 'vector2022':
			return renderAllnoticeBot(items, custom);
		case 'moeskin':
			return renderMoeskinAllnotice(items, custom, currentContent);
	}
}

export {
	FAILED_PROPOSAL_WINDOW_DAYS,
	PASSED_PROPOSAL_WINDOW_DAYS,
};
