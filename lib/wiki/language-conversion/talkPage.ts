import Parser from 'wikiparser-node';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';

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
 * Update or remove `{{Invalid CGroup}}` on an article's talk page.
 */
export function updateInvalidCGroupTalkPage(
	talkContent: string,
	unregisteredGroups: string[],
): { changed: boolean; content: string; removed: boolean } {
	const INVALID_RE = /^Template:Invalid[ _]CGroup$/i;
	const root = Parser.parse(talkContent);
	const [existing, ...duplicates] = root.querySelectorAll<TranscludeToken>('template')
		.filter((t) => INVALID_RE.test(t.name));

	if (!unregisteredGroups.length) {
		if (!existing) {
			return { changed: false, content: talkContent, removed: false };
		}
		for (const notice of [existing, ...duplicates]) {
			removeNotice(notice);
		}
		return { changed: true, content: root.toString(), removed: true };
	}

	const groupArgs = unregisteredGroups.join('|');
	if (!existing) {
		const block = `{{Invalid CGroup|${groupArgs}}}`;
		return { changed: true, content: talkContent.trim() ? `${block}\n${talkContent}` : block, removed: false };
	}

	const existingArgs = existing.getAllArgs().map((a) => (a.value || '').trim()).filter(Boolean);
	const argsMatch = existingArgs.length === unregisteredGroups.length
		&& unregisteredGroups.every((g) => existingArgs.includes(g));
	if (argsMatch && !duplicates.length) {
		return { changed: false, content: talkContent, removed: false };
	}

	if (!argsMatch) {
		existing.replaceWith(`{{Invalid CGroup|${groupArgs}}}`);
	}
	for (const notice of duplicates) {
		removeNotice(notice);
	}
	return { changed: true, content: root.toString(), removed: false };
}
