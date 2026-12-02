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
	'ArchiveBox',
	'Archivebox',
	'Auto-archive',
	'档案馆',
	'檔案館',
];
