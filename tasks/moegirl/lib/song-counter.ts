import Parser from 'wikiparser-node';
import type { AstRange, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

Parser.config = 'moegirl';

type SongCountFields = Record<string, number | Record<string, number>>;
export type SongCountData = Record<string, number | SongCountFields>;

function templateCount(parsed: WikiToken | AstRange): number {
	const templates = parsed.querySelectorAll<TranscludeToken>('template#Template:China_Temple_Song, template#Template:Temple_Song, template#Template:China_Legendary_Song');
	return templates.filter((template) => template.getValue('nocount') !== 'true').length;
}

function sectionCount(parsed: WikiToken, sections: Record<string, number>): void {
	parsed.sections()
		?.slice(1) // 忽略序言
		.forEach((section) => {
			const header = (section.firstChild as { innerText?: string } | undefined)?.innerText ?? '';
			if (header in sections) {
				sections[header] = templateCount(section);
			}
		});
}

/** Resolve the existing count configuration into the unique wiki pages to read. */
export function collectSongCountTitles(setData: SongCountData): string[] {
	return [...new Set(Object.entries(setData).flatMap(([page, counts]) => {
		if (typeof counts === 'number') {
			return page;
		}
		if (typeof counts.root === 'number' || counts.section || counts['bilibili投稿'] || counts['YouTube投稿']) {
			return Object.entries(counts).flatMap(([subpage, count]) => {
				switch (subpage) {
					case 'root':
					case 'section':
						return [page];
					case 'bilibili投稿':
					case 'YouTube投稿':
						return typeof count === 'number'
							? [`${page}/${subpage}`]
							: Object.keys(count).map((subsub) => `${page}/${subpage}/${subsub}`);
					default:
						return [`${page}/${subpage}`];
				}
			});
		}
		return Object.keys(counts).map((subpage) => `${page}/${subpage}`);
	}))];
}

/** Update only the counters configured for a readable page. */
export function updateSongCount(setData: SongCountData, title: string, content: string): void {
	const [root, sub, subsub] = title.split(/\/(?!Ego)/);
	const parsed = Parser.parse(content);
	const fields = setData[root] as SongCountFields;
	switch (sub) {
		case undefined:
			if (typeof fields?.root === 'number') {
				fields.root = templateCount(parsed);
			} else if (fields?.section) {
				sectionCount(parsed, fields.section as Record<string, number>);
			} else {
				setData[root] = templateCount(parsed);
			}
			break;
		case '梗曲相关':
			sectionCount(parsed, fields[sub] as Record<string, number>);
			break;
		case 'YouTube投稿':
		case 'bilibili投稿':
			if (subsub) {
				(fields[sub] as Record<string, number>)[subsub] = templateCount(parsed);
			} else {
				fields[sub] = templateCount(parsed);
			}
			break;
		default:
			fields[sub] = templateCount(parsed);
			break;
	}
}
