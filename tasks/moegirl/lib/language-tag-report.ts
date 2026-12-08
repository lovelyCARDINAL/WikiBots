import { Buffer } from 'node:buffer';
import Parser from 'wikiparser-node';
import type { ExtToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

const languages = {
	ja: '日语',
	ko: '韩语',
	vi: '越南语',
	zh: '中文',
} as const;
type Language = keyof typeof languages;

type TemplateRule = Language | 'lang' | 'ruby' | 'rubya' | 'rubyh';

const languageTemplates = {
	'Template:Lang': 'lang',
	'Template:Lj': 'ja',
	'Template:Ljr': 'ja',
	'Template:Ljd': 'ja',
	'Template:Lang-ja': 'ja',
	'Template:Lang-ko': 'ko',
	'Template:Lang-vi': 'vi',
	'Template:Lang-zh': 'zh',
	'Template:Ruby': 'ruby',
	'Template:Rubya': 'rubya',
	'Template:Rubyh': 'rubyh',
} as const satisfies Record<string, TemplateRule>;

const defaultTemplateRules: ReadonlyMap<string, TemplateRule> = new Map(Object.entries(languageTemplates));
export const languageTagTemplates = [...defaultTemplateRules.keys()];

export interface LanguageTemplatePage {
	title: string;
	missing?: boolean;
	redirects?: Array<{ title: string }>;
}

export function resolveLanguageTemplateRules(pages: LanguageTemplatePage[]): Map<string, TemplateRule> {
	const rules = new Map<string, TemplateRule>();
	for (const { title, missing, redirects } of pages) {
		const key = Parser.normalizeTitle(title).title;
		const rule = defaultTemplateRules.get(key);
		if (!rule || missing) {
			continue;
		}
		rules.set(key, rule);
		for (const { title: redirect } of redirects ?? []) {
			const alias = Parser.normalizeTitle(redirect).title;
			if (!defaultTemplateRules.has(alias)) {
				rules.set(alias, rule);
			}
		}
	}
	return rules;
}

// Reviewed subset of GB2312 minus CP932, not a test for what constitutes Japanese.
const simplified = new Set('这们为东车马书电门间开关说语动圆艺术协边专业乐么义乡亲认让请问见觉欢读实经给众传进远过还迟选连运迁适达铁钟错龙鱼鸟飞创剑别则战戏软线继编级总亿场买卖图脑码终设详证谈译误记');
const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const hangul = /\p{Script=Hangul}/u;
const letter = /\p{L}/u;

const skippedContexts = 'ext#ref, ext#references, ext#syntaxhighlight, ext#source, ext#nowiki, category, file';
const inlineContainers = new Set(['parameter-value', 'link-text', 'link-target', 'ext-link-text', 'quote']);

interface Finding {
	language: Language;
	template: string;
	part?: string;
	reason: string;
	characters: string;
	snippet: string;
}

export interface LanguageTagReportPage {
	pageid: number;
	title: string;
	findings: Finding[];
}

function visibleText(node: WikiToken | WikiToken['childNodes'][number]): string {
	switch (node.type) {
		case 'text':
			return node.data;
		case 'link': {
			const display = node.childNodes.find(({ type }) => type === 'link-text');
			return display ? visibleText(display) : node.firstChild ? visibleText(node.firstChild) : '';
		}
		case 'ext-link':
			return node.childNodes.filter(({ type }) => type === 'ext-link-text').map(visibleText).join('');
		case 'ext':
			return node.name === 'nowiki' ? (node as ExtToken).innerText ?? '' : '';
		case 'comment':
		case 'html':
			return '';
		default:
			return inlineContainers.has(node.type) ? node.childNodes.map(visibleText).join('') : ' ';
	}
}

function signals(language: Language, character: string): string | undefined {
	if (language === 'ja' && simplified.has(character)) {
		return '疑似简体字';
	}
	if (language !== 'ja' && letter.test(character) && kana.test(character)) {
		return '含日文假名';
	}
	if (language !== 'ko' && letter.test(character) && hangul.test(character)) {
		return '含韩文字母';
	}
	return undefined;
}

function getLanguageKey(code: string | undefined): Language | undefined {
	const match = /^([a-z]{2})(?:-[a-z0-9]{2,8})*$/iu.exec(code?.trim() ?? '');
	const key = match?.[1].toLowerCase();
	return key && Object.hasOwn(languages, key) ? key as Language : undefined;
}

interface TaggedText {
	code?: string;
	text: string;
	part?: string;
}

function visibleArgument(template: TranscludeToken, index: number): string {
	const value = template.getArg(index)?.lastChild;
	return value ? visibleText(value) : '';
}

function* taggedTexts(template: TranscludeToken, rule: TemplateRule): Generator<TaggedText> {
	switch (rule) {
		case 'lang':
			yield { code: template.getValue(1), text: visibleArgument(template, 2) };
			break;
		case 'ruby':
		case 'rubyh': {
			const baseCode = template.getValue(rule === 'ruby' ? 3 : 4)?.trim();
			const readingCode = rule === 'ruby' ? template.getValue(4)?.trim() || baseCode : baseCode;
			yield { code: baseCode, text: visibleArgument(template, 1), part: '正文' };
			yield { code: readingCode, text: visibleArgument(template, 2), part: '注音' };
			break;
		}
		case 'rubya': {
			const code = template.getValue('lang') ?? 'ja';
			for (let i = 1; ; i++) {
				const value = template.getArg(i)?.lastChild;
				if (!value || !value.text().trim()) {
					break;
				}
				const [base, reading] = visibleText(value).split(/[_、]/u, 2);
				yield { code, text: base, part: `第 ${i} 组正文` };
				yield { code, text: reading ?? '', part: `第 ${i} 组注音` };
			}
			break;
		}
		default:
			yield { code: rule, text: visibleArgument(template, 1) };
	}
}

export function findSuspiciousLanguageTags(wikitext: string, rules = defaultTemplateRules): Finding[] {
	const root = Parser.parse(wikitext);
	const findings: Finding[] = [];
	for (const template of root.querySelectorAll<TranscludeToken>('template')) {
		const { name } = template;
		const rule = rules.get(name);
		if (!rule || template.closest(skippedContexts)) {
			continue;
		}
		for (const { code, text: visible, part } of taggedTexts(template, rule)) {
			const language = getLanguageKey(code);
			if (!language) {
				continue;
			}
			const text = [...visible.normalize('NFC').replace(/\s+/gu, ' ').trim()];
			const found = new Map<string, { characters: Set<string>; index: number }>();
			if (text.length && code?.trim().toLowerCase() === 'zh') {
				found.set('泛用 zh 标记，可能阻止字词转换', { characters: new Set(), index: 0 });
			}
			for (const [index, character] of text.entries()) {
				const reason = signals(language, character);
				if (!reason) {
					continue;
				}
				const match = found.get(reason) ?? { characters: new Set<string>(), index };
				match.characters.add(character);
				found.set(reason, match);
			}
			for (const [reason, { characters, index }] of found) {
				const start = Math.max(0, index - 24);
				const end = Math.min(text.length, start + 80);
				findings.push({
					language,
					template: name.slice('Template:'.length),
					part,
					reason,
					characters: [...characters].slice(0, 20).join('、'),
					snippet: (start > 0 ? '…' : '') + text.slice(start, end).join('') + (end < text.length ? '…' : ''),
				});
			}
		}
	}
	return findings;
}

// Encode active wikitext before inserting page labels and excerpts into table cells.
function literal(value: string): string {
	return value.replace(/[^\p{L}\p{M}\p{N} ()、…-]/gu, (character) => `&#${character.codePointAt(0)};`);
}

export const languageTagReportMarker = '<!-- WikiBots: report-language-tags -->';

export function buildLanguageTagReport(pages: LanguageTagReportPage[], scanned: number): string {
	const lines = [
		languageTagReportMarker,
		'本页由机器人生成，列出主命名空间中疑似使用错误语言标记的条目。命中不代表用错；专名、引文等请结合上下文判断。',
		'目前检查日语、韩语、越南语和中文。不展开嵌套模板，也不以标点或有无假名来判断文字的语言。泛用 zh 单独列出，请检查是否有必要禁止字词转换。',
		`已检查 ${scanned} 个条目，其中 ${pages.length} 个有疑似问题。`,
	];
	if (pages.length) {
		const sorted = pages.toSorted((a, b) => a.pageid - b.pageid);
		const rows: string[] = [];
		let bytes = 0;
		for (const { pageid, title, findings } of sorted) {
			const unique = [...new Map(findings.map((entry) => [JSON.stringify(entry), entry])).values()];
			const shown = unique.slice(0, 5);
			const evidence = shown.map(({ language, template, part, reason, characters, snippet }) => `${languages[language]}（<code>${literal(template)}</code>${part ? ` · ${part}` : ''}）：${reason}${characters ? `：${literal(characters)}` : ''}（<code>${literal(snippet)}</code>）`);
			if (unique.length > shown.length) {
				evidence.push(`另有 ${unique.length - shown.length} 项未列出`);
			}
			const row = `|-\n| [[Special:Redirect/page/${pageid}|${literal(title)}]] || ${evidence.join('<br>')}`;
			bytes += Buffer.byteLength(row) + 1;
			if (bytes > 750_000) {
				break;
			}
			rows.push(row);
		}
		if (rows.length < sorted.length) {
			lines.push(`为避免超过页面大小限制，下表只列出前 ${rows.length} 个条目（按页面 ID 排序）。`);
		}
		lines.push('{| class="wikitable sortable"', '! 条目 !! 标记、命中原因与片段', ...rows, '|}');
	}
	return [...lines, '', '[[Category:萌娘百科数据报告]]'].join('\n');
}
