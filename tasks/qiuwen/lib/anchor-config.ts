import Parser from 'wikiparser-node';
import type { ExtractAnchorsOptions } from '#lib/wiki/anchor/index.ts';

export const QIUWEN_ANCHOR_CONFIG_TITLE = 'User:星海/Bot/fixArchiveAnchor.json';
export const QIUWEN_SECTION_LINK_TEMPLATES = /^Template:(?:Section[ _]?link|Section|Slink|§l)$/i;

export const QIUWEN_ANCHOR_OPTIONS: ExtractAnchorsOptions = {
	singleArgTemplates: null,
	multiArgTemplates: /^Template:(?:anchors?|multianchor|锚点?|錨點?)$/i,
	stopOnEmptyMultiArg: false,
};

export const QIUWEN_ARCHIVE_TEMPLATES = [
	'Archives',
	'Archive box',
];

// Skip User talk (3), NEA (204), and NEA talk (205): allow broken anchors without editing them or posting talk notices.
export const QIUWEN_SKIP_NAMESPACES = new Set([3, 204, 205]);

// Keep User pages readable as anchor targets, but do not rewrite their links in the daily task.
export const QIUWEN_SKIP_LINK_SOURCE_NAMESPACES = new Set([2]);

export function getQiuwenTeahouseArchiveRoot(boardTitle: string): { title: string; category: string } | undefined {
	const { ns, main } = Parser.normalizeTitle(boardTitle);
	if (ns !== 5) {return;}
	const board = /^(?:茶馆|茶館)\/(?!存[档檔](?:\/|$))(.+)$/.exec(main);
	if (!board) {return;}
	return { title: `求闻百科讨论:茶馆/存档/${board[1]}`, category: 'Category:讨论页存档' };
}
