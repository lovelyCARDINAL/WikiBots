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

/**
 * Update or remove the site's unregistered conversion group notice.
 */
export function updateInvalidCGroupTalkPage(
	talkContent: string,
	unregisteredGroups: string[],
	unregisteredTemplate = DEFAULT_UNREGISTERED_TEMPLATE,
): { changed: boolean; content: string; removed: boolean } {
	const template = Parser.normalizeTitle(unregisteredTemplate, 10);
	const normalizedTitle = template.title.toLowerCase();
	const root = Parser.parse(talkContent);
	const [existing, ...duplicates] = root.querySelectorAll<TranscludeToken>('template')
		.filter((t) => Parser.normalizeTitle(t.name, 10).title.toLowerCase() === normalizedTitle);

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
		const arg = notice.newAnonArg(group);
		arg.escape();
		return arg.value.trim();
	});
	const block = notice.toString();
	if (!existing) {
		return { changed: true, content: talkContent.trim() ? `${block}\n${talkContent}` : block, removed: false };
	}

	const existingArgs = existing.getAllArgs().map((a) => (a.value || '').trim()).filter(Boolean);
	const argsMatch = existingArgs.length === escapedGroups.length
		&& escapedGroups.every((g) => existingArgs.includes(g));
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
