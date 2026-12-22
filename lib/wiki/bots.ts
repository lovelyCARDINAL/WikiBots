import Parser from 'wikiparser-node';
import type { TranscludeToken, WikiToken } from './parserTypes.ts';

/** Check page-level editing restrictions and, when requested, notification opt-outs. */
export function deniesBotEdit(
	content: string | WikiToken,
	botName?: string,
	notification: boolean | string = false,
): boolean {
	const root = typeof content === 'string' ? Parser.parse(content) : content;
	const botTitle = botName ? Parser.normalizeTitle(botName, 2).getTitle() : undefined;
	const matchesBot = (list: string): boolean => list.split(',').some((entry) => {
		const name = entry.trim();
		return name.toLowerCase() === 'all'
			|| Boolean(name && name.toLowerCase() !== 'none' && botTitle && Parser.normalizeTitle(name, 2).getTitle() === botTitle);
	});
	return root.querySelectorAll<TranscludeToken>('template').some((template) => {
		if (template.name === 'Template:Nobots') {
			return true;
		}
		if (template.name !== 'Template:Bots') {
			return false;
		}
		const allow = template.getValue('allow');
		const deny = template.getValue('deny');
		const optout = template.getValue('optout')?.split(',').map((entry) => entry.trim().toLowerCase()) ?? [];
		return allow !== undefined && !matchesBot(allow) || deny !== undefined && matchesBot(deny)
			|| Boolean(notification && (optout.includes('all')
				|| typeof notification === 'string' && optout.includes(notification.toLowerCase())));
	});
}
