import Parser from 'wikiparser-node';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

export const DEFAULT_UNREGISTERED_TEMPLATE = 'Template:Invalid CGroup';

function removeNotice(notice: TranscludeToken): void {
	const prev = notice.previousSibling;
	const next = notice.nextSibling;
	const atLineStart = !prev || prev.type === 'text' && /\n$/.test(prev.data);
	if (atLineStart && next?.type === 'text' && next.data.startsWith('\n')) {
		next.replaceData(next.data.slice(1));
	}
	notice.remove();
}

// These notice arguments can be preprocessed again when the wiki template formats
// them into links. Keep only plain title characters and the controlled equals
// escape active in wikitext; encode punctuation, line breaks, and magic words.
function encodeGroupLabel(group: string): string {
	return group.trim().replaceAll('{{=}}', '=').replace(/__+|[^\p{L}\p{M}\p{N} ./_=-]/gu, (literal) => {
		return Array.from(literal, (character) => `&#${character.codePointAt(0)};`).join('');
	});
}

/**
 * Update or remove the site's unregistered conversion group notice.
 */
export function updateInvalidCGroupTalkPage(
	talkContent: string,
	unregisteredGroups: string[],
	unregisteredTemplate = DEFAULT_UNREGISTERED_TEMPLATE,
): { changed: boolean; content: string; removed: boolean } {
	const template = Parser.normalizeTitle(unregisteredTemplate, 10);
	const normalizedTitle = template.getTitle().toLowerCase();
	const root = Parser.parse(talkContent);
	const [existing, ...duplicates] = root.querySelectorAll<TranscludeToken>('template')
		.filter((t) => Parser.normalizeTitle(t.name, 10).getTitle().toLowerCase() === normalizedTitle);

	if (!unregisteredGroups.length) {
		if (!existing) {
			return { changed: false, content: talkContent, removed: false };
		}
		for (const notice of [existing, ...duplicates]) {
			removeNotice(notice);
		}
		return { changed: true, content: root.toString(), removed: true };
	}

	const notice = Parser.parse(`{{${template.main}}}`).firstChild as TranscludeToken;
	const escapedGroups = unregisteredGroups.map((group) => {
		const arg = notice.newAnonArg(encodeGroupLabel(group));
		arg.escape();
		return arg.lastChild.toString();
	});
	const block = notice.toString();
	if (!existing) {
		return { changed: true, content: talkContent.trim() ? `${block}\n${talkContent}` : block, removed: false };
	}

	const existingArgs = existing.getAllArgs();
	const existingKeys = new Set(existing.getKeys());
	const existingValues = existingArgs.map((arg) => arg.lastChild.toString().trim()).sort();
	const argsMatch = existingArgs.length === escapedGroups.length
		&& escapedGroups.every((_, index) => existingKeys.has(String(index + 1)))
		&& escapedGroups.toSorted().every((group, index) => existingValues[index] === group);
	if (argsMatch && !duplicates.length) {
		return { changed: false, content: talkContent, removed: false };
	}

	if (!argsMatch) {
		existing.replaceWith(block);
	}
	for (const notice of duplicates) {
		removeNotice(notice);
	}
	return { changed: true, content: root.toString(), removed: false };
}
