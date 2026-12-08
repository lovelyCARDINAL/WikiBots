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
const han = /\p{Script=Han}/u;
const neutral = /[\p{Script=Common}\p{Script=Inherited}]/u;
const scriptRules = new Map([
	['latn', { label: 'Latn', allowed: /\p{Script=Latin}/u }],
	['hani', { label: 'Hani', allowed: han }],
	['hans', { label: 'Hans', allowed: han }],
	['hant', { label: 'Hant', allowed: han }],
	['jpan', { label: 'Jpan', allowed: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u }],
	['hira', { label: 'Hira', allowed: /\p{Script=Hiragana}/u }],
	['kana', { label: 'Kana', allowed: /\p{Script=Katakana}/u }],
	['hang', { label: 'Hang', allowed: hangul }],
	['kore', { label: 'Kore', allowed: /[\p{Script=Hangul}\p{Script=Han}]/u }],
	['bopo', { label: 'Bopo', allowed: /\p{Script=Bopomofo}/u }],
	['cyrl', { label: 'Cyrl', allowed: /\p{Script=Cyrillic}/u }],
]);
// Common contrasting forms. Shared forms such as 后、里、面、干、云 do not by themselves prove a mismatch.
const chineseVariantPairs = [
	'这這', '们們', '东東', '车車', '马馬', '书書', '电電', '门門', '间間', '开開', '关關', '说說', '语語',
	'动動', '圆圓', '艺藝', '术術', '边邊', '专專', '业業', '乐樂', '义義', '乡鄉', '亲親', '认認', '让讓',
	'请請', '问問', '见見', '觉覺', '欢歡', '读讀', '实實', '经經', '给給', '众眾', '传傳', '进進', '远遠',
	'过過', '还還', '迟遲', '选選', '连連', '运運', '迁遷', '达達', '铁鐵', '钟鐘', '错錯', '龙龍', '鱼魚',
	'鸟鳥', '飞飛', '创創', '剑劍', '则則', '战戰', '戏戲', '软軟', '线線', '继繼', '编編', '级級', '总總',
	'场場', '买買', '卖賣', '图圖', '脑腦', '码碼', '终終', '设設', '详詳', '证證', '谈談', '译譯', '误誤',
	'记記', '汉漢', '话話', '网網', '简簡', '对對', '国國', '学學', '写寫', '统統',
];
const simplifiedOnly = new Set(chineseVariantPairs.map(([form]) => form));
const traditionalOnly = new Set(chineseVariantPairs.map(([, form]) => form));

function getChineseVariantMismatch(script: string | undefined, character: string): string | undefined {
	if (script === 'Hant' && simplifiedOnly.has(character)) {
		return '繁体中文标记中有疑似简体字';
	}
	if (script === 'Hans' && traditionalOnly.has(character)) {
		return '简体中文标记中有疑似繁体字';
	}
	return undefined;
}

const chinesePhrases = [
	'这是一个', '這是一個', '这是我的', '這是我的', '我们的', '我們的',
	'你们的', '你們的', '他们的', '他們的', '如果你想', '你可以把', '我不知道',
	'因为这个', '因為這個', '请不要把', '請不要把',
];

function getExplicitScript(code: string | undefined) {
	const match = /^[a-z]{2}(?:-[a-z]{3})?-([a-z]{4})(?=-|$)/iu.exec(code?.trim() ?? '');
	return match && scriptRules.get(match[1].toLowerCase());
}

const skippedContexts = 'ext#ref, ext#references, ext#syntaxhighlight, ext#source, ext#nowiki, category, file';
const inlineContainers = new Set(['parameter-value', 'link-text', 'link-target', 'ext-link-text', 'quote']);

export interface Finding {
	language: Language;
	template: string;
	part?: string;
	reason: string;
	characters: string;
	snippet: string;
}

export interface LanguageTagModelCandidate {
	text: string;
	template: string;
	part?: string;
}

function makeSnippet(text: string[], index: number): string {
	const start = Math.max(0, index - 24);
	const end = Math.min(text.length, start + 80);
	return (start ? '…' : '') + text.slice(start, end).join('') + (end < text.length ? '…' : '');
}

export function modelFinding(candidate: LanguageTagModelCandidate, prediction: 'zh-Hans' | 'zh-Hant'): Finding {
	return {
		language: 'ja',
		template: candidate.template,
		part: candidate.part,
		reason: prediction === 'zh-Hans' ? '模型疑似中文（偏简体）' : '模型疑似中文（偏繁体）',
		characters: '',
		snippet: makeSnippet([...candidate.text], 0),
	};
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

export function findSuspiciousLanguageTags(wikitext: string, rules = defaultTemplateRules, modelCandidates?: LanguageTagModelCandidate[]): Finding[] {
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
			const normal = visible.normalize('NFC').replace(/\s+/gu, ' ').trim();
			const text = [...normal];
			const explicit = getExplicitScript(code);
			const templateLabel = name.slice('Template:'.length);
			if (language === 'ja') {
				if (modelCandidates && text.every((character) => !letter.test(character) || han.test(character))
					&& text.filter((character) => han.test(character)).length >= 4) {
					modelCandidates.push({ text: normal, template: templateLabel, part });
				}
				const phrases = chinesePhrases
					.map((phrase) => ({ phrase, index: normal.indexOf(phrase) }))
					.filter(({ index }) => index >= 0)
					.sort((a, b) => a.index - b.index);
				if (phrases.length) {
					findings.push({
						language,
						template: templateLabel,
						part,
						reason: '疑似中文词组',
						characters: phrases.map(({ phrase }) => phrase).join('、'),
						snippet: makeSnippet(text, [...normal.slice(0, phrases[0].index)].length),
					});
				}
			}
			const found = new Map<string, { characters: Set<string>; index: number }>();
			if (text.length && code?.trim().toLowerCase() === 'zh') {
				found.set('泛用 zh 标记，可能阻止字词转换', { characters: new Set(), index: 0 });
			}
			for (const [index, character] of text.entries()) {
				const mismatch = explicit && letter.test(character) && !neutral.test(character) && !explicit.allowed.test(character);
				const scriptReason = mismatch ? `书写系统与 ${explicit.label} 不符`
					: explicit && (kana.test(character) || hangul.test(character)) ? undefined : signals(language, character);
				const reason = scriptReason ?? (language === 'zh' ? getChineseVariantMismatch(explicit?.label, character) : undefined);
				if (!reason) {
					continue;
				}
				const match = found.get(reason) ?? { characters: new Set<string>(), index };
				match.characters.add(character);
				found.set(reason, match);
			}
			for (const [reason, { characters, index }] of found) {
				findings.push({
					language,
					template: templateLabel,
					part,
					reason,
					characters: [...characters].slice(0, 20).join('、'),
					snippet: makeSnippet(text, index),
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

export function renderLanguageTagEvidence(findings: Finding[]): string {
	const unique = [...new Map(findings.map((entry) => [JSON.stringify(entry), entry])).values()];
	const shown = unique.slice(0, 5);
	const evidence = shown.map(({ language, template, part, reason, characters, snippet }) => `${languages[language]}（<code>${literal(template)}</code>${part ? ` · ${part}` : ''}）：${reason}${characters ? `：${literal(characters)}` : ''}（<code>${literal(snippet)}</code>）`);
	if (unique.length > shown.length) {
		evidence.push(`另有 ${unique.length - shown.length} 项未列出`);
	}
	return evidence.join('<br>');
}

export function buildLanguageTagReport(
	pages: LanguageTagReportPage[],
	total: number,
	retained: ReadonlyMap<number, { title: string; evidence: string }> = new Map(),
	key?: string,
): string {
	const all = new Map(retained);
	for (const { pageid, title, findings } of pages) {
		if (findings.length) {
			all.set(pageid, { title, evidence: renderLanguageTagEvidence(findings) });
		} else {
			all.delete(pageid);
		}
	}
	const lines = [
		languageTagReportMarker,
		...key ? [`<!-- WikiBots: language-tag-rules ${key} -->`] : [],
		'本页由机器人生成，列出主命名空间中疑似使用错误语言标记的条目。命中不代表用错；专名、引文等请结合上下文判断。',
		'目前检查日语、韩语、越南语和中文。不展开嵌套模板，也不以标点或有无假名来判断文字的语言。泛用 zh 单独列出，请检查是否有必要禁止字词转换。',
		'显式标记 Hans 或 Hant 时，额外检查有区分度的常用简繁字。',
		'模型疑似中文是 CJClassifier 对标为日语的纯汉字片段的判断，不证明语言标记错误。',
		`当前有 ${total} 个候选条目，其中 ${all.size} 个有疑似问题。`,
	];
	if (all.size) {
		const sorted = [...all].sort(([a], [b]) => a - b);
		const rows: string[] = [];
		let bytes = 0;
		for (const [pageid, { title, evidence }] of sorted) {
			const row = `|-\n| [[Special:Redirect/page/${pageid}|${literal(title)}]] || ${evidence}`;
			bytes += Buffer.byteLength(row) + 1;
			if (bytes > 750_000) {
				break;
			}
			rows.push(row);
		}
		if (rows.length < sorted.length) {
			lines.push('<!-- WikiBots: language-tag-truncated -->', `为避免超过页面大小限制，下表只列出前 ${rows.length} 个条目（按页面 ID 排序）。`);
		}
		lines.push('{| class="wikitable sortable"', '! 条目 !! 标记、命中原因与片段', ...rows, '|}');
	}
	return [...lines, '', '[[Category:萌娘百科数据报告]]'].join('\n');
}
