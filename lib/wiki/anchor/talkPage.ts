import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { isRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import type { ExtToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import { normalizeAnchor } from './index.ts';

interface UpdateBrokenAnchorsOptions {
	addLinks?: string[];
	isStillBroken?: (title: string, anchor: string) => boolean;
	removeTemplate?: string;
	subjectTitle?: string;
}

/**
 * Extract normalized `{ title, anchor }` from a `{{Broken anchors}}` list line,
 * supporting both `<nowiki>[[Title#Anchor|...]]</nowiki> ...` and legacy `[[Title#Anchor]]` entries.
 */
function parseBrokenAnchorLine(line: string, defaultTitle?: string): { title: string; anchor: string } | null {
	const root = Parser.parse(line);
	const nowiki = root.querySelector<ExtToken>('ext#nowiki');
	const link = nowiki && typeof nowiki.innerText === 'string'
		? Parser.parse(nowiki.innerText).querySelector('link')
		: root.querySelector('link');
	if (!link?.fragment) {
		return null;
	}
	const rawTitle = link.name || defaultTitle;
	if (!rawTitle) {
		return null;
	}
	return {
		title: Parser.normalizeTitle(rawTitle).title,
		anchor: normalizeAnchor(link.fragment),
	};
}

/**
 * Remove a template token and collapse its trailing newline when it occupied its own line.
 */
function removeTemplateCleanly(tpl: TranscludeToken): void {
	const prev = tpl.previousSibling;
	const next = tpl.nextSibling;
	const atLineStart = !prev || prev.type === 'text' && /\n$/.test(prev.data);
	if (atLineStart && next?.type === 'text' && next.data.startsWith('\n')) {
		next.replaceData(next.data.slice(1));
	}
	tpl.remove();
}

function removeTemplatesByName(root: WikiToken, templateName: string): boolean {
	const targetName = Parser.normalizeTitle(templateName).title;
	let removed = false;
	for (const tpl of root.querySelectorAll<TranscludeToken>('template')) {
		if (Parser.normalizeTitle(tpl.name).title === targetName) {
			removeTemplateCleanly(tpl);
			removed = true;
		}
	}
	return removed;
}

function pruneExistingLinks(
	rawLinks: string,
	isStillBroken: (title: string, anchor: string) => boolean,
	subjectTitle?: string,
): { keptLines: string[]; existingNormalized: Set<string>; removedCount: number } {
	const keptLines: string[] = [];
	const existingNormalized = new Set<string>();
	let removedCount = 0;

	for (const line of rawLinks.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
		const parsed = parseBrokenAnchorLine(line, subjectTitle);
		if (!parsed) {
			keptLines.push(line);
			continue;
		}
		if (!isStillBroken(parsed.title, parsed.anchor)) {
			removedCount++;
			continue;
		}
		existingNormalized.add(`[[${parsed.title}#${parsed.anchor}]]`);
		keptLines.push(line);
	}
	return { keptLines, existingNormalized, removedCount };
}

function appendNewLinks(
	addLinks: string[],
	existingNormalized: Set<string>,
	keptLines: string[],
	subjectTitle?: string,
): number {
	let addedCount = 0;
	for (const newLink of addLinks) {
		const parsed = parseBrokenAnchorLine(newLink, subjectTitle);
		const key = parsed ? `[[${parsed.title}#${parsed.anchor}]]` : newLink;
		if (!existingNormalized.has(key)) {
			existingNormalized.add(key);
			keptLines.push(`* ${newLink}`);
			addedCount++;
		}
	}
	return addedCount;
}

/**
 * Update or remove `{{Broken anchors|links=...}}` on a talk page using wikiparser-node.
 */
function updateBrokenAnchorsTalkPage(
	talkContent: string,
	{ addLinks = [], isStillBroken = () => true, removeTemplate = '', subjectTitle }: UpdateBrokenAnchorsOptions = {},
): { changed: boolean; content: string; addedCount: number; removedCount: number; templateRemoved: boolean } {
	const BROKEN_ANCHORS_RE = /^Template:Broken[ _]anchors$/i;
	const root = Parser.parse(talkContent);
	const removedNoticeTpl = addLinks.length > 0 && removeTemplate
		? removeTemplatesByName(root, removeTemplate)
		: false;

	const template = root.querySelectorAll<TranscludeToken>('template').find((t) => BROKEN_ANCHORS_RE.test(t.name));
	if (!template) {
		if (!addLinks.length) {
			return { changed: false, content: talkContent, addedCount: 0, removedCount: 0, templateRemoved: false };
		}
		const cleanedTalk = root.toString();
		const block = `{{Broken anchors\n|links=\n${addLinks.map((l) => `* ${l}`).join('\n')}\n}}`;
		return {
			changed: true,
			content: cleanedTalk.trim() ? `${block}\n${cleanedTalk}` : block,
			addedCount: addLinks.length,
			removedCount: 0,
			templateRemoved: false,
		};
	}

	const { keptLines, existingNormalized, removedCount } = pruneExistingLinks(
		template.getValue('links') || '',
		isStillBroken,
		subjectTitle,
	);
	const addedCount = appendNewLinks(addLinks, existingNormalized, keptLines, subjectTitle);

	let templateRemoved = false;
	if (keptLines.length === 0) {
		removeTemplateCleanly(template);
		templateRemoved = true;
	} else if (addedCount > 0 || removedCount > 0) {
		template.setValue('links', `\n${keptLines.join('\n')}\n`);
	}

	return {
		changed: addedCount > 0 || removedCount > 0 || templateRemoved || removedNoticeTpl,
		content: root.toString(),
		addedCount,
		removedCount,
		templateRemoved,
	};
}

interface FixAnchorConfig {
	archiveTemplates: string[];
	archivePages: string[];
	/** Full titles of archive subpages that use a custom naming scheme. */
	archiveSubpages: string[];
	ignorePages: string[];
}

interface LoadFixAnchorConfigOptions {
	title?: string;
	defaultArchiveTemplates?: string[];
}

const DEFAULT_ARCHIVE_TEMPLATES = [
	'ArchiveBox',
	'Archives',
	'Auto-archive',
	'档案馆',
	'提问求助区页顶/档案馆',
	'讨论版页顶/旧版/档案馆',
	'用户存档页顶',
];

/**
 * Load external JSON configuration from a wiki config page (defaulting to
 * `User:星海子/BotConfig/fixArchiveAnchor.json`), falling back to defaults if missing or invalid.
 */
async function loadFixAnchorConfig(
	api: MediaWikiApi,
	{
		title = 'User:星海子/BotConfig/fixArchiveAnchor.json',
		defaultArchiveTemplates = DEFAULT_ARCHIVE_TEMPLATES,
	}: LoadFixAnchorConfigOptions = {},
): Promise<FixAnchorConfig> {
	const defaults: FixAnchorConfig = {
		archiveTemplates: defaultArchiveTemplates,
		archivePages: [],
		archiveSubpages: [],
		ignorePages: [],
	};
	try {
		const { data } = await api.post<{
			query?: { pages?: Record<string, { missing?: boolean; revisions?: Array<{ content?: string }> }> };
		}>({
			prop: 'revisions',
			titles: title,
			rvprop: 'content',
		}, { retry: 15 });
		const page = Object.values(data?.query?.pages || {})[0];
		const raw = page?.revisions?.[0]?.content;
		if (!raw || page?.missing) {
			return defaults;
		}
		const parsed = JSON.parse(raw) as Partial<FixAnchorConfig>;
		return {
			archiveTemplates: Array.isArray(parsed.archiveTemplates) ? parsed.archiveTemplates : defaults.archiveTemplates,
			archivePages: Array.isArray(parsed.archivePages) ? parsed.archivePages : defaults.archivePages,
			archiveSubpages: Array.isArray(parsed.archiveSubpages)
				? parsed.archiveSubpages.filter((entry) => typeof entry === 'string' && entry.trim())
				: defaults.archiveSubpages,
			ignorePages: Array.isArray(parsed.ignorePages) ? parsed.ignorePages : defaults.ignorePages,
		};
	} catch (err) {
		if (isRestrictedPageRead(err)) {
			throw err;
		}
		console.warn(`Failed to load ${title}, using defaults:`, err instanceof Error ? err.message : String(err));
		return defaults;
	}
}

export type {
	FixAnchorConfig,
	LoadFixAnchorConfigOptions,
};

export {
	updateBrokenAnchorsTalkPage,
	parseBrokenAnchorLine,
	loadFixAnchorConfig,
};
