import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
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
		title: Parser.normalizeTitle(rawTitle).getTitle(),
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
	const targetName = Parser.normalizeTitle(templateName).getTitle();
	let removed = false;
	for (const tpl of root.querySelectorAll<TranscludeToken>('template')) {
		if (Parser.normalizeTitle(tpl.name).getTitle() === targetName) {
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
 * `User:星海子/BotConfig/fixArchiveAnchor.json`), falling back to defaults only when the configuration page is confirmed missing.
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
	const { data } = await api.post<{
		warnings?: unknown;
		query?: { pages?: Record<string, { missing?: boolean; invalid?: boolean; revisions?: Array<{ content?: string }> }> };
	}>({
		prop: 'revisions',
		titles: title,
		rvprop: 'content',
	}, { retry: 15 });
	const pages = Object.values(data?.query?.pages ?? {});
	const page = pages[0];
	if (data?.warnings || pages.length !== 1 || !page || page.invalid) {
		throw new Error(`无法确认锚点配置页：${title}`);
	}
	if (page.missing === true) {
		return defaults;
	}
	const raw = page.revisions?.[0]?.content;
	if (typeof raw !== 'string' || !raw.trim()) {
		throw new Error(`无法读取锚点配置页：${title}`);
	}
	let config: unknown;
	try {
		config = JSON.parse(raw);
	} catch {
		throw new Error(`锚点配置不是有效的 JSON：${title}`);
	}
	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		throw new Error(`锚点配置必须是 JSON 对象：${title}`);
	}
	const parsed = config as Record<string, unknown>;
	const readList = (key: keyof FixAnchorConfig): string[] => {
		const value = parsed[key];
		if (value === undefined) {
			return defaults[key];
		}
		if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
			throw new Error(`锚点配置的 ${key} 必须是字符串列表：${title}`);
		}
		return value;
	};
	return {
		archiveTemplates: readList('archiveTemplates'),
		archivePages: readList('archivePages'),
		archiveSubpages: readList('archiveSubpages').filter((entry) => entry.trim()),
		ignorePages: readList('ignorePages'),
	};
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
