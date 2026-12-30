import { load as loadHtml } from 'cheerio';
import { useParserConfig } from '#lib/config/parser/useParser.ts';
import type { LinkToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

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
	return dateStartMs <= nowMs && nowMs < dateStartMs + windowDays * DAY_MS;
}

/**
 * Extract plain text from an HTML fragment using Cheerio's HTML parser.
 */
function extractHtmlText(html: string): string {
	return loadHtml(html).text().trim();
}

/**
 * Escape characters that would break a MediaWiki `[[target|label]]` link label.
 */
function sanitizeLinkLabel(label: string): string {
	return label.replaceAll('|', '{{!}}').replaceAll('[[', '').replaceAll(']]', '').trim();
}

/**
 * Encode wikilink-breaking syntax characters inside section anchors.
 */
function sanitizeLinkAnchor(anchor: string): string {
	return anchor
		.replaceAll('[', '%5B')
		.replaceAll(']', '%5D')
		.replaceAll('|', '%7C')
		.replaceAll('{', '%7B')
		.replaceAll('}', '%7D')
		.replace(/[\r\n]+/g, ' ')
		.trim();
}

/**
 * Parse `MediaWiki:Allnotice/bot/custom.json`, failing closed on malformed non-empty config.
 */
export function parseCustomConfig(rawContent: string | undefined): AllnoticeCustomConfig {
	if (!rawContent?.trim()) {
		return {};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawContent);
	} catch (error) {
		throw new Error(`解析 ${ALLNOTICE_CUSTOM_TITLE} 失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`解析 ${ALLNOTICE_CUSTOM_TITLE} 失败：根节点必须为 JSON 对象`);
	}
	const record = parsed as Record<string, unknown>;
	const linkDisplayText: Record<string, string> = {};
	if (record.linkDisplayText !== undefined) {
		if (!record.linkDisplayText || typeof record.linkDisplayText !== 'object' || Array.isArray(record.linkDisplayText)) {
			throw new Error(`解析 ${ALLNOTICE_CUSTOM_TITLE} 失败：linkDisplayText 必须为 JSON 对象`);
		}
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

		if (dateMs !== null && dateMs > nowMs) {
			continue;
		}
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

function collectLatestTimestampMs(items: readonly DiscussionToolsItem[] | undefined, nowMs: number): number | null {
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
			if (Number.isFinite(parsed) && parsed <= nowMs && (maxMs === null || parsed > maxMs)) {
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
		const headingText = extractHtmlText(thread.html);
		if (!headingText || INVALID_NOTICE_RE.test(headingText)) {
			continue;
		}
		const latestMs = collectLatestTimestampMs(thread.replies, nowMs);
		if (latestMs === null || nowMs - latestMs >= NOTICE_WINDOW_DAYS * DAY_MS) {
			continue;
		}
		const label = sanitizeLinkLabel(stripTrailingDate(headingText));
		links.push(`[[${ADMIN_NOTICE_BOARD}#${sanitizeLinkAnchor(thread.id)}|${label}]]`);
	}
	return links;
}

function normalizeTemplateTitle(name: string): string {
	return Parser.normalizeTitle(name, 10).getTitle();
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
 * When multiple vote rounds exist, any active vote wins over concluded rounds.
 */
export function detectVoteState(root: WikiToken, nowMs: number): NoticeVoteState {
	let hasEndedVote = false;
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
		const startMs = startSec * 1_000;
		if (nowMs < startMs) {
			continue;
		}
		if (nowMs < startMs + days * DAY_MS) {
			return 'voting';
		}
		hasEndedVote = true;
	}
	return hasEndedVote ? 'voted' : 'discussing';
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

function safeDecodeUriComponent(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function normalizeParseSectionLine(line: string): string {
	return extractHtmlText(line);
}

interface RightsAnchorContext {
	level2ParseSections: readonly ParseSection[];
	usedIndices: Set<number>;
	sameCount: boolean;
}

function resolveRightsSectionAnchor(
	headingText: string,
	fallbackId: string,
	sourceLevel2Index: number,
	{ level2ParseSections, usedIndices, sameCount }: RightsAnchorContext,
): string {
	let matchedIndex = -1;
	for (let i = 0; i < level2ParseSections.length; i++) {
		if (usedIndices.has(i)) {
			continue;
		}
		const candidate = level2ParseSections[i]!;
		if (candidate.line !== undefined) {
			if (normalizeParseSectionLine(candidate.line) === headingText) {
				matchedIndex = i;
				break;
			}
			continue;
		}
		const rawAnchor = candidate.linkAnchor || candidate.anchor;
		if (rawAnchor && safeDecodeUriComponent(rawAnchor).replaceAll('_', ' ').trim() === headingText) {
			matchedIndex = i;
			break;
		}
	}

	if (matchedIndex === -1 && sameCount && !usedIndices.has(sourceLevel2Index)) {
		const fallbackCandidate = level2ParseSections[sourceLevel2Index];
		if (fallbackCandidate && fallbackCandidate.line === undefined) {
			matchedIndex = sourceLevel2Index;
		}
	}

	if (matchedIndex !== -1) {
		usedIndices.add(matchedIndex);
		const section = level2ParseSections[matchedIndex]!;
		const resolved = section.linkAnchor || section.anchor;
		if (resolved) {
			return sanitizeLinkAnchor(resolved);
		}
	}
	return sanitizeLinkAnchor(fallbackId);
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
	const level2Sections = (root.sections() ?? []).filter((section) => {
		const heading = section.querySelector('heading');
		return heading?.level === 2;
	});
	const level2ParseSections = parseSections.filter((section) => section.level === '2');
	const sameCount = level2ParseSections.length === level2Sections.length;
	const anchorContext: RightsAnchorContext = { level2ParseSections, usedIndices: new Set<number>(), sameCount };

	for (const [sourceLevel2Index, section] of level2Sections.entries()) {
		const heading = section.querySelector('heading')!;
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

		const anchor = resolveRightsSectionAnchor(
			headingText,
			heading.id,
			sourceLevel2Index,
			anchorContext,
		);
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

/** Only replace complete list items; never drop unrecognized wikitext between them. */
function readListItems(inner: string, id: string): string[] {
	const items: string[] = [];
	const tokens = /<!--[\s\S]*?-->|<li\b[^>]*>[\s\S]*?<\/li>/gi;
	let end = 0;
	for (const match of inner.matchAll(tokens)) {
		if (inner.slice(end, match.index).trim()) {
			throw new Error(`#${id} 含无法识别的列表内容，已中止以避免误覆写`);
		}
		items.push(match[0]);
		end = match.index + match[0].length;
	}
	if (inner.slice(end).trim()) {
		throw new Error(`#${id} 含无法识别的列表内容，已中止以避免误覆写`);
	}
	return items;
}

function normalizeLinkKey(link: LinkToken): string | null {
	if (!link.link) {
		return null;
	}
	const title = link.link.getTitle();
	const cleanFragment = link.link.fragment?.replaceAll('_', ' ').trim() ?? '';
	if (!cleanFragment || cleanFragment.toLowerCase() === 'mw-page-base') {
		return title;
	}
	return `${title}#${cleanFragment}`;
}

function parseLinkTargetKey(wikitext: string): string | null {
	const root = Parser.parse(wikitext);
	const link = root.querySelector<LinkToken>('link');
	return link ? normalizeLinkKey(link) : null;
}

function findMatchingDivEnd(html: string, divStart: number): number {
	const tokenRe = /<!--[\s\S]*?-->|<div\b[^>]*>|<\/div\s*>/gi;
	tokenRe.lastIndex = divStart;
	let depth = 0;
	for (let match = tokenRe.exec(html); match; match = tokenRe.exec(html)) {
		const token = match[0];
		if (token.startsWith('<!--')) {
			continue;
		}
		if (token.startsWith('</')) {
			depth--;
			if (depth === 0) {
				return match.index + token.length;
			}
		} else if (!token.endsWith('/>')) {
			depth++;
		}
	}
	return -1;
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
	const root = Parser.parse(wikilink.trim());
	const link = root.querySelector<LinkToken>('link');
	if (!link?.link || !link.firstChild) {
		return `<li>${wikilink.trim()}</li>`;
	}
	const rawTarget = link.firstChild.text().trim();
	const rawLabel = link.length > 1
		? link.childNodes.slice(1).map((node) => node.toString()).join('').trim()
		: link.innerText.trim();
	const hashIndex = rawTarget.indexOf('#');
	const rawPage = (hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex)).trim();
	const rawFragment = hashIndex === -1 ? '' : rawTarget.slice(hashIndex + 1).trim();
	const normalizedSpacePage = rawPage.replaceAll('_', ' ');
	const customLabel = custom.linkDisplayText?.[normalizedSpacePage] ?? custom.linkDisplayText?.[rawPage];
	const label = customLabel ? sanitizeLinkLabel(customLabel) : rawLabel;
	const resolvedTarget = link.link.fragment?.trim() ? `${rawPage}#${rawFragment}` : rawPage;
	return `<li>[[${resolvedTarget}|${label}]]</li>`;
}

interface ParsedMoeskinCommentBlock {
	raw: string;
	groups: Set<MoeskinGroupKey>;
	groupDivs: Partial<Record<MoeskinGroupKey, string>>;
}

interface ParsedMoeskinContent {
	leadingPrefix: string;
	pinnedBeforeUl: string;
	pinnedAfterUl: string;
	betweenPinnedAndTopNotice: string;
	topNoticeOpenTag: string;
	topNoticeExtraPrefix: string;
	topNoticeExtraSuffix: string;
	topNoticeCloseTag: string;
	trailingSuffix: string;
	existingAnnouncements: Array<{ key: string | null; li: string }>;
	pinnedUlComments: string[];
	existingNoticesByKey: Map<string, string>;
	existingTopNoticeLiByKey: Map<string, string>;
	activeGroupLis: Record<MoeskinGroupKey, string[]>;
	manualGroupItems: Record<MoeskinGroupKey, string[]>;
	groupBeforeUl: Partial<Record<MoeskinGroupKey, string>>;
	groupAfterUl: Partial<Record<MoeskinGroupKey, string>>;
	commentBlocks: ParsedMoeskinCommentBlock[];
}

function scanTopNoticeGroupTokens(body: string): Array<
	| { kind: 'comment'; raw: string; start: number; end: number }
	| { kind: 'group'; group: MoeskinGroupKey; raw: string; start: number; end: number }
> {
	const tokens: Array<
		| { kind: 'comment'; raw: string; start: number; end: number }
		| { kind: 'group'; group: MoeskinGroupKey; raw: string; start: number; end: number }
	> = [];
	const scanRe = /<!--[\s\S]*?-->|<div\b[^>]*\bid=(["'])topNotice-(discussing|voting|voted)\1[^>]*>/gi;
	for (let match = scanRe.exec(body); match; match = scanRe.exec(body)) {
		const raw = match[0];
		if (raw.startsWith('<!--')) {
			tokens.push({ kind: 'comment', raw, start: match.index, end: match.index + raw.length });
			continue;
		}
		const groupEnd = findMatchingDivEnd(body, match.index);
		if (groupEnd === -1) {
			throw new Error(`MediaWiki:Moeskin-allnotice 中 #topNotice-${match[2]} 标签未闭合，已中止以避免误覆写`);
		}
		tokens.push({
			kind: 'group',
			group: match[2] as MoeskinGroupKey,
			raw: body.slice(match.index, groupEnd),
			start: match.index,
			end: groupEnd,
		});
		scanRe.lastIndex = groupEnd;
	}
	return tokens;
}

function extractDivParts(divHtml: string): { beforeUl: string; ulInner: string; afterUl: string } | null {
	const ulOpen = /<ul\b[^>]*>/i.exec(divHtml);
	const ulClose = /<\/ul\s*>/i.exec(divHtml);
	if (!ulOpen || !ulClose || ulClose.index < ulOpen.index + ulOpen[0].length) {
		return null;
	}
	return {
		beforeUl: divHtml.slice(0, ulOpen.index + ulOpen[0].length),
		ulInner: divHtml.slice(ulOpen.index + ulOpen[0].length, ulClose.index),
		afterUl: divHtml.slice(ulClose.index),
	};
}

function findUncommentedDivStart(html: string, id: 'topNotice-pinnedAnnouncement' | 'topNotice'): RegExpExecArray | null {
	const scanRe = new RegExp(`<!--([\\s\\S]*?)-->|<div\\b[^>]*\\bid=(["'])${id}\\2[^>]*>`, 'gi');
	for (let match = scanRe.exec(html); match; match = scanRe.exec(html)) {
		if (!match[0].startsWith('<!--')) {
			return match;
		}
	}
	return null;
}

function parseMoeskinCommentBlock(raw: string): ParsedMoeskinCommentBlock | undefined {
	const groups = new Set<MoeskinGroupKey>();
	const groupDivs: Partial<Record<MoeskinGroupKey, string>> = {};
	for (const inner of scanTopNoticeGroupTokens(raw.slice(4, -3))) {
		if (inner.kind === 'group') {
			groups.add(inner.group);
			groupDivs[inner.group] = inner.raw;
		}
	}
	return groups.size > 0 ? { raw, groups, groupDivs } : undefined;
}

function readActiveMoeskinGroup(result: ParsedMoeskinContent, group: MoeskinGroupKey, raw: string): void {
	const parts = extractDivParts(raw);
	if (!parts || result.groupBeforeUl[group] !== undefined) {
		throw new Error(`#topNotice-${group} 结构异常，已中止以避免误覆写`);
	}
	result.groupBeforeUl[group] = parts.beforeUl;
	result.groupAfterUl[group] = parts.afterUl;
	for (const li of readListItems(parts.ulInner, `topNotice-${group}`)) {
		if (li.startsWith('<!--')) {
			result.manualGroupItems[group].push(li);
			continue;
		}
		result.activeGroupLis[group].push(li);
		const key = parseLinkTargetKey(li);
		if (key && isBotTrackedTopNoticeKey(key)) {
			result.existingTopNoticeLiByKey.set(key, li);
		} else {
			result.manualGroupItems[group].push(li);
		}
	}
}

function readMoeskinTopNoticeBody(result: ParsedMoeskinContent, topNoticeBody: string): void {
	const tokens = scanTopNoticeGroupTokens(topNoticeBody);
	const groupLikeRanges: Array<{ start: number; end: number }> = [];
	const standaloneComments: string[] = [];

	for (const token of tokens) {
		if (token.kind === 'group') {
			readActiveMoeskinGroup(result, token.group, token.raw);
		} else {
			const block = parseMoeskinCommentBlock(token.raw);
			if (!block) {
				standaloneComments.push(token.raw);
				continue;
			}
			result.commentBlocks.push(block);
		}
		groupLikeRanges.push({ start: token.start, end: token.end });
	}

	if (groupLikeRanges.length > 0) {
		const firstStart = groupLikeRanges[0]!.start;
		const lastEnd = groupLikeRanges.at(-1)!.end;
		const prefix = topNoticeBody.slice(0, firstStart).trim();
		const suffix = topNoticeBody.slice(lastEnd).trim();
		const middleParts: string[] = [];
		for (let i = 0; i < groupLikeRanges.length - 1; i++) {
			const between = topNoticeBody.slice(groupLikeRanges[i]!.end, groupLikeRanges[i + 1]!.start).trim();
			if (between) {
				middleParts.push(between);
			}
		}
		result.topNoticeExtraPrefix = prefix;
		result.topNoticeExtraSuffix = [...middleParts, ...suffix ? [suffix] : []].join('\n');
	} else {
		const fallbackExtra = topNoticeBody.trim() || standaloneComments.join('\n');
		result.topNoticeExtraPrefix = fallbackExtra;
	}
}

function parseMoeskinContent(currentContent: string): ParsedMoeskinContent {
	const result: ParsedMoeskinContent = {
		leadingPrefix: '',
		pinnedBeforeUl: '<div id="topNotice-pinnedAnnouncement"><h2>公告</h2><ul>',
		pinnedAfterUl: '</ul></div>',
		betweenPinnedAndTopNotice: '\n',
		topNoticeOpenTag: '<div id="topNotice">',
		topNoticeExtraPrefix: '',
		topNoticeExtraSuffix: '',
		topNoticeCloseTag: '<hr></div>',
		trailingSuffix: ' __NOTOC__',
		existingAnnouncements: [],
		pinnedUlComments: [],
		existingNoticesByKey: new Map(),
		existingTopNoticeLiByKey: new Map(),
		activeGroupLis: {
			discussing: [],
			voting: [],
			voted: [],
		},
		manualGroupItems: {
			discussing: [],
			voting: [],
			voted: [],
		},
		groupBeforeUl: {},
		groupAfterUl: {},
		commentBlocks: [],
	};

	if (!currentContent.trim()) {
		return result;
	}

	const pinnedMatch = findUncommentedDivStart(currentContent, 'topNotice-pinnedAnnouncement');
	const topNoticeMatch = findUncommentedDivStart(currentContent, 'topNotice');
	if (!pinnedMatch || !topNoticeMatch) {
		throw new Error('MediaWiki:Moeskin-allnotice 缺少 #topNotice-pinnedAnnouncement 或 #topNotice 容器，已中止以避免误覆写');
	}

	const pinnedStart = pinnedMatch.index;
	const pinnedEnd = findMatchingDivEnd(currentContent, pinnedStart);
	const topNoticeStart = topNoticeMatch.index;
	const topNoticeEnd = findMatchingDivEnd(currentContent, topNoticeStart);
	if (pinnedEnd === -1 || topNoticeEnd === -1 || topNoticeStart < pinnedEnd) {
		throw new Error('MediaWiki:Moeskin-allnotice 容器结构异常或标签未闭合，已中止以避免误覆写');
	}

	result.leadingPrefix = currentContent.slice(0, pinnedStart);
	result.betweenPinnedAndTopNotice = currentContent.slice(pinnedEnd, topNoticeStart);
	result.trailingSuffix = currentContent.slice(topNoticeEnd);

	const pinnedHtml = currentContent.slice(pinnedStart, pinnedEnd);
	const pinnedParts = extractDivParts(pinnedHtml);
	if (!pinnedParts) {
		throw new Error('MediaWiki:Moeskin-allnotice 中 #topNotice-pinnedAnnouncement 缺少 <ul>...</ul> 列表，已中止以避免误覆写');
	}
	result.pinnedBeforeUl = pinnedParts.beforeUl;
	result.pinnedAfterUl = pinnedParts.afterUl;

	for (const rawItem of readListItems(pinnedParts.ulInner, 'topNotice-pinnedAnnouncement')) {
		if (rawItem.startsWith('<!--')) {
			result.pinnedUlComments.push(rawItem);
			continue;
		}
		const key = parseLinkTargetKey(rawItem);
		if (key && isAdminNoticeKey(key)) {
			result.existingNoticesByKey.set(key, rawItem);
		} else {
			result.existingAnnouncements.push({ key, li: rawItem });
		}
	}

	result.topNoticeOpenTag = topNoticeMatch[0];
	const rawBody = currentContent.slice(topNoticeStart + topNoticeMatch[0].length, topNoticeEnd);
	const closeDivMatch = /(<hr\s*\/?>\s*)?<\/div\s*>\s*$/i.exec(rawBody);
	if (!closeDivMatch) {
		throw new Error('MediaWiki:Moeskin-allnotice 中 #topNotice 结束标签异常，已中止以避免误覆写');
	}
	result.topNoticeCloseTag = closeDivMatch[0];
	const topNoticeBody = rawBody.slice(0, closeDivMatch.index);

	readMoeskinTopNoticeBody(result, topNoticeBody);

	return result;
}

function renderMoeskinPinnedBlock(parsed: ParsedMoeskinContent, items: NoticeItems, custom: AllnoticeCustomConfig): string {
	const announcementLis: string[] = parsed.existingAnnouncements.map((entry) => entry.li);
	const seenAnnouncementKeys = new Set<string>(
		parsed.existingAnnouncements.map((entry) => entry.key).filter((key): key is string => Boolean(key)),
	);

	for (const link of [...items.pinnedAnnouncements, ...items.newAnnouncements]) {
		const key = parseLinkTargetKey(link);
		if (!key || seenAnnouncementKeys.has(key)) {
			continue;
		}
		seenAnnouncementKeys.add(key);
		announcementLis.push(toMoeskinLi(link, custom));
	}

	const noticeLis: string[] = [];
	const seenNoticeKeys = new Set<string>();
	for (const link of items.newNotices) {
		const key = parseLinkTargetKey(link);
		if (!key || seenNoticeKeys.has(key)) {
			continue;
		}
		seenNoticeKeys.add(key);
		noticeLis.push(parsed.existingNoticesByKey.get(key) ?? toMoeskinLi(link, custom));
	}

	const pinnedLines = [...announcementLis, ...noticeLis, ...parsed.pinnedUlComments];
	return `${parsed.pinnedBeforeUl}\n${pinnedLines.length ? `${pinnedLines.join('\n')}\n` : ''}${parsed.pinnedAfterUl}`;
}

function resolveMoeskinGroupItems(parsed: ParsedMoeskinContent, items: NoticeItems, custom: AllnoticeCustomConfig): Record<MoeskinGroupKey, string[]> {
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
			const normalizedKey = parseLinkTargetKey(link);
			if (!normalizedKey || seen.has(normalizedKey)) {
				continue;
			}
			seen.add(normalizedKey);
			resolvedGroupItems[group].push(parsed.existingTopNoticeLiByKey.get(normalizedKey) ?? toMoeskinLi(link, custom));
		}
		resolvedGroupItems[group].push(...parsed.manualGroupItems[group]);
	}
	return resolvedGroupItems;
}

function renderMoeskinGroups(parsed: ParsedMoeskinContent, resolvedGroupItems: Record<MoeskinGroupKey, string[]>): string[] {
	const topNoticeBlocks: string[] = [];
	if (parsed.topNoticeExtraPrefix) {
		topNoticeBlocks.push(parsed.topNoticeExtraPrefix);
	}
	const handledGroups = new Set<MoeskinGroupKey>();

	for (const { key: group, heading } of MOESKIN_GROUPS) {
		if (handledGroups.has(group)) {
			continue;
		}
		const groupItems = resolvedGroupItems[group];
		const defaultBefore = `<div id="topNotice-${group}"><h2>${heading}</h2><ul>`;
		const defaultAfter = '</ul></div>';
		const beforeUl = parsed.groupBeforeUl[group] ?? defaultBefore;
		const afterUl = parsed.groupAfterUl[group] ?? defaultAfter;
		// Leave a customized wrapper visible even when its last tracked item expires.
		if (groupItems.length > 0 || beforeUl.replace(/>\s+</g, '><') !== defaultBefore
			|| afterUl.replace(/>\s+</g, '><') !== defaultAfter) {
			topNoticeBlocks.push(`${beforeUl}\n${groupItems.join('\n')}\n${afterUl}`);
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

		topNoticeBlocks.push(`<!--${defaultBefore}\n${defaultAfter}-->`);
	}
	if (parsed.topNoticeExtraSuffix) {
		topNoticeBlocks.push(parsed.topNoticeExtraSuffix);
	}
	return topNoticeBlocks;
}

/**
 * Render `MediaWiki:Moeskin-allnotice` wikitext preserving append-only announcements,
 * human-edited labels until expiry, commented empty sections, and surrounding custom content.
 */
export function renderMoeskinAllnotice(
	items: NoticeItems,
	custom: AllnoticeCustomConfig = {},
	currentContent = '',
): string {
	const parsed = parseMoeskinContent(currentContent);

	const pinnedBlock = renderMoeskinPinnedBlock(parsed, items, custom);
	const topNoticeBlocks = renderMoeskinGroups(parsed, resolveMoeskinGroupItems(parsed, items, custom));

	return `${parsed.leadingPrefix}${pinnedBlock}${parsed.betweenPinnedAndTopNotice}${parsed.topNoticeOpenTag}\n${topNoticeBlocks.join('\n')}\n${parsed.topNoticeCloseTag}${parsed.trailingSuffix}`;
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

export interface NoticeSectionDiff {
	label: string;
	beforeCount: number;
	afterCount: number;
	added: string[];
	removed: string[];
}

interface NoticeSectionEntry {
	key: string;
	display: string;
}

function linkTokenToEntry(link: LinkToken): NoticeSectionEntry | null {
	const key = normalizeLinkKey(link);
	if (!key) {
		return null;
	}
	const display = link.innerText.trim() || link.firstChild?.text().trim() || link.link?.getTitle() || key;
	return { key, display };
}

function snippetToSectionEntry(snippet: string): NoticeSectionEntry | null {
	const root = Parser.parse(snippet);
	const link = root.querySelector<LinkToken>('link');
	if (link) {
		return linkTokenToEntry(link);
	}
	const text = extractHtmlText(snippet);
	return text ? { key: text, display: text } : null;
}

function extractVectorSectionEntries(html: string, id: string): NoticeSectionEntry[] {
	const $ = loadHtml(html);
	const innerHtml = $(`#${id}`).html();
	if (!innerHtml) {
		return [];
	}
	const root = Parser.parse(innerHtml);
	const entries: NoticeSectionEntry[] = [];
	for (const link of root.querySelectorAll<LinkToken>('link')) {
		const entry = linkTokenToEntry(link);
		if (entry) {
			entries.push(entry);
		}
	}
	return entries;
}

function extractSectionsForSkin(
	skin: AnnounceSkin,
	content: string,
): Array<{ label: string; entries: NoticeSectionEntry[] }> {
	if (skin === 'moeskin') {
		const parsed = parseMoeskinContent(content);
		const mapSnippets = (snippets: readonly string[]): NoticeSectionEntry[] => snippets
			.map(snippetToSectionEntry)
			.filter((entry): entry is NoticeSectionEntry => entry !== null);
		return [
			{ label: '公告', entries: mapSnippets(parsed.existingAnnouncements.map((entry) => entry.li)) },
			{ label: '7日内新通告', entries: mapSnippets([...parsed.existingNoticesByKey.values()]) },
			{ label: '讨论中事项', entries: mapSnippets(parsed.activeGroupLis.discussing) },
			{ label: '投票中事项', entries: mapSnippets(parsed.activeGroupLis.voting) },
			{ label: '已结束投票', entries: mapSnippets(parsed.activeGroupLis.voted) },
		];
	}
	return [
		{ label: '置顶公告', entries: extractVectorSectionEntries(content, 'topNotice-pinnedAnnouncement') },
		{ label: '7日内新公告', entries: extractVectorSectionEntries(content, 'topNotice-newAnnouncement') },
		{ label: '7日内新通告', entries: extractVectorSectionEntries(content, 'topNotice-newNotice') },
		{ label: '讨论中事项', entries: extractVectorSectionEntries(content, 'topNotice-discussing') },
		{ label: '投票中事项', entries: extractVectorSectionEntries(content, 'topNotice-voting') },
		{ label: '已结束投票', entries: extractVectorSectionEntries(content, 'topNotice-voted') },
		{ label: '最近已通过提案', entries: extractVectorSectionEntries(content, 'topNotice-passedRecently') },
		{ label: '最近未通过提案', entries: extractVectorSectionEntries(content, 'topNotice-failedRecently') },
	];
}

/**
 * Diff rendered section items between previous and next page contents for deployment reporting.
 */
export function diffAllnoticeSections(
	skin: AnnounceSkin,
	beforeContent: string,
	afterContent: string,
): NoticeSectionDiff[] {
	const beforeSections = extractSectionsForSkin(skin, beforeContent);
	const afterSections = extractSectionsForSkin(skin, afterContent);

	return afterSections.map((afterSection, index) => {
		const beforeEntries = beforeSections[index]?.entries ?? [];
		const afterEntries = afterSection.entries;
		const beforeKeys = new Set(beforeEntries.map((entry) => entry.key));
		const afterKeys = new Set(afterEntries.map((entry) => entry.key));
		return {
			label: afterSection.label,
			beforeCount: beforeEntries.length,
			afterCount: afterEntries.length,
			added: afterEntries.filter((entry) => !beforeKeys.has(entry.key)).map((entry) => entry.display),
			removed: beforeEntries.filter((entry) => !afterKeys.has(entry.key)).map((entry) => entry.display),
		};
	});
}

function formatSectionCount(diff: NoticeSectionDiff): string {
	if (diff.added.length === 0 && diff.removed.length === 0) {
		return String(diff.afterCount);
	}
	if (diff.added.length > 0 && diff.removed.length === 0) {
		return `${diff.afterCount}（+${diff.added.length}）`;
	}
	if (diff.removed.length > 0 && diff.added.length === 0) {
		return `${diff.afterCount}（-${diff.removed.length}）`;
	}
	return `${diff.afterCount}（+${diff.added.length}/-${diff.removed.length}）`;
}

/**
 * Render the concise Markdown deployment report (`actions.md` / step summary).
 */
export function formatAllnoticeReport(options: {
	skin: AnnounceSkin;
	targetTitle: string;
	beforeContent: string;
	afterContent: string;
	changed: boolean;
	revId?: number;
	oldRevId?: number;
}): string[] {
	const diffs = diffAllnoticeSections(options.skin, options.beforeContent, options.afterContent);
	const changedDiffs = diffs.filter((diff) => diff.added.length > 0 || diff.removed.length > 0);

	const lines: string[] = [
		`## ${getReportTitleForSkin(options.skin)}`,
		'',
		'### 汇总',
		'',
		...diffs.map((diff) => `- ${diff.label}：${formatSectionCount(diff)}`),
	];

	if (changedDiffs.length > 0) {
		lines.push('', '### 变动详情');
		for (const diff of changedDiffs) {
			lines.push('', `#### ${diff.label}`, ...diff.added.map((item) => `- 新增：${item}`), ...diff.removed.map((item) => `- 移除：${item}`));
		}
	}

	const statusLine = options.changed ? `已更新 \`${options.targetTitle}\`。` : `\`${options.targetTitle}\` 内容无变动，跳过更新。`;
	lines.push('', '### 结果', '', statusLine);
	if (options.revId !== undefined) {
		const oldidLink = `[oldid=${options.revId}](<https://mzh.moegirl.org.cn/index.php?oldid=${options.revId}>)`;
		if (options.changed) {
			const diffUrl = options.oldRevId !== undefined
				? `https://mzh.moegirl.org.cn/index.php?diff=${options.revId}&oldid=${options.oldRevId}`
				: `https://mzh.moegirl.org.cn/index.php?diff=prev&oldid=${options.revId}`;
			lines.push('', `- ${oldidLink} · [diff](<${diffUrl}>)`);
		} else {
			lines.push('', `- ${oldidLink}`);
		}
	}

	return lines;
}

export {
	FAILED_PROPOSAL_WINDOW_DAYS,
	PASSED_PROPOSAL_WINDOW_DAYS,
};
