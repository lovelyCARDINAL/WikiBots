import { Buffer } from 'node:buffer';
import Parser from 'wikiparser-node';
import { formatCST } from '#lib/runtime/date.ts';
import type { ExtToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

const languages = {
	ja: '日语',
	ko: '韩语',
	vi: '越南语',
	zh: '中文',
	en: '英语',
} as const;
type Language = keyof typeof languages;

type TemplateRule = Language | 'lang' | 'ruby' | 'rubya' | 'rubyh' | 'photrans' | 'photrans2' | 'photransa';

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
	'Template:Photrans': 'photrans',
	'Template:Photrans2': 'photrans2',
	'Template:Photransa': 'photransa',
	// Keep known template redirects here so discovery and parsing use the same titles.
	'Template:Furigana': 'ruby',
	'Template:PT': 'photrans',
} as const satisfies Record<string, TemplateRule>;

export const languageTagRules: ReadonlyMap<string, TemplateRule> = new Map(Object.entries(languageTemplates));

// Reviewed subset of GB2312 minus CP932, not a test for what constitutes Japanese.
const simplified = new Set('这们为东车马书电门间开关说语动圆艺术协边专业乐么义乡亲认让请问见觉欢读实经给众传进远过还迟选连运迁适达铁钟错龙鱼鸟飞创剑别则战戏软线继编级总亿场买卖图脑码终设详证谈译误记');
const kana = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const hangul = /\p{Script=Hangul}/u;
const letter = /\p{L}/u;
const latin = /\p{Script=Latin}/u;
const inlineLetters = /[\p{Script=Latin}\p{Script=Greek}]/u;
const han = /\p{Script=Han}/u;
const bopomofo = /\p{Script=Bopomofo}/u;
const neutral = /[\p{Script=Common}\p{Script=Inherited}]/u;
const scriptRules = new Map([
	['latn', { label: 'Latn', allowed: latin }],
	['hani', { label: 'Hani', allowed: han }],
	['hans', { label: 'Hans', allowed: han }],
	['hant', { label: 'Hant', allowed: han }],
	['jpan', { label: 'Jpan', allowed: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u }],
	['hira', { label: 'Hira', allowed: /\p{Script=Hiragana}/u }],
	['kana', { label: 'Kana', allowed: /\p{Script=Katakana}/u }],
	['hang', { label: 'Hang', allowed: hangul }],
	['kore', { label: 'Kore', allowed: /[\p{Script=Hangul}\p{Script=Han}]/u }],
	['bopo', { label: 'Bopo', allowed: bopomofo }],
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

const skippedContexts = 'ext#ref, ext#references, ext#syntaxhighlight, ext#source, ext#nowiki, category, file, ext-link-url';
const inlineContainers = new Set(['parameter-value', 'link-text', 'link-target', 'ext-link-text', 'quote']);

export interface Finding {
	language: Language;
	template: string;
	code?: string;
	part?: string;
	reason: string;
	characters: string;
	snippet: string;
}

export interface LanguageTagModelCandidate {
	text: string;
	template: string;
	code?: string;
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
		code: candidate.code,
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

type VisiblePiece = string | TranscludeToken;

function getLinkLabel(node: WikiToken | WikiToken['childNodes'][number]) {
	return node.childNodes.find(({ type }) => type === 'link-text') ?? node.firstChild;
}

function isHiddenLinkTarget(template: TranscludeToken): boolean {
	for (let target = template.closest('link-target'); target; target = target.parentNode?.closest('link-target')) {
		const link = target.parentNode;
		if (link && getLinkLabel(link) !== target) {
			return true;
		}
	}
	return false;
}

function* visiblePieces(node: WikiToken | WikiToken['childNodes'][number]): Generator<VisiblePiece> {
	switch (node.type) {
		case 'text':
			yield node.data;
			break;
		case 'template':
			yield node as TranscludeToken;
			break;
		case 'link': {
			const display = getLinkLabel(node);
			if (display) {
				yield* visiblePieces(display);
			}
			break;
		}
		case 'ext-link':
			for (const child of node.childNodes.filter(({ type }) => type === 'ext-link-text')) {
				yield* visiblePieces(child);
			}
			break;
		case 'ext':
			if (node.name === 'nowiki') {
				yield (node as ExtToken).innerText ?? '';
			}
			break;
		case 'comment':
		case 'html':
			break;
		default:
			if (inlineContainers.has(node.type)) {
				for (const child of node.childNodes) {
					yield* visiblePieces(child);
				}
			} else {
				yield ' ';
			}
	}
}

function signals(language: Language, character: string): string | undefined {
	if (language === 'en' && han.test(character)) {
		return '英语标记中含汉字，可能阻止字词转换';
	}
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
	const tag = code?.trim() ?? '';
	// A language parameter is a tag, not arbitrary displayed wikitext.
	if (tag.length > 255) {
		return undefined;
	}
	const match = /^([a-z]{2})(?:-[a-z0-9]{2,8})*$/iu.exec(tag);
	const key = match?.[1].toLowerCase();
	return key && Object.hasOwn(languages, key) ? key as Language : undefined;
}

interface TaggedText {
	code?: string;
	text: string;
	part?: string;
	nested: TranscludeToken[];
}

function appendVisiblePiece(tagged: TaggedText, piece: VisiblePiece): void {
	if (typeof piece === 'string') {
		tagged.text += piece;
	} else {
		// The nested template is scored separately. Do not concatenate its neighbors.
		tagged.text += ' ';
		tagged.nested.push(piece);
	}
}

function collectArgument(template: TranscludeToken, index: number, code: string | undefined, part?: string): TaggedText {
	const tagged: TaggedText = { code, part, text: '', nested: [] };
	const value = template.getArg(index)?.lastChild;
	if (value) {
		for (const piece of visiblePieces(value)) {
			appendVisiblePiece(tagged, piece);
		}
	}
	return tagged;
}

function* taggedReadingPair(template: TranscludeToken, rule: 'ruby' | 'photrans' | 'rubyh', inherited?: string): Generator<TaggedText> {
	const baseCode = template.getValue(rule === 'rubyh' ? 4 : 3)?.trim() || inherited;
	let readingCode = baseCode;
	if (rule !== 'rubyh') {
		const reading = template.getValue(4)?.trim();
		// Ruby omits its annotation language wrapper for an explicit blank.
		readingCode = rule === 'ruby' && reading === '' ? inherited : reading || baseCode;
	}
	yield collectArgument(template, 1, baseCode, '正文');
	yield collectArgument(template, 2, readingCode, '注音');
}

function collectAnnotationFields(
	value: WikiToken | WikiToken['childNodes'][number],
	key: number,
	code: string | undefined,
	separator: string | RegExp,
): TaggedText[] {
	const parts: TaggedText[] = [
		{ code, part: `第 ${key} 组正文`, text: '', nested: [] },
		{ code, part: `第 ${key} 组注音`, text: '', nested: [] },
	];
	let field = 0;
	for (const piece of visiblePieces(value)) {
		if (typeof piece !== 'string') {
			appendVisiblePiece(parts[field], piece);
			continue;
		}
		const [first, ...rest] = piece.split(separator);
		appendVisiblePiece(parts[field], first);
		for (const text of rest) {
			field++;
			if (field >= parts.length) {
				break;
			}
			appendVisiblePiece(parts[field], text);
		}
		if (field >= parts.length) {
			break;
		}
	}
	return parts;
}

function* taggedAnnotationGroups(template: TranscludeToken, rule: 'rubya' | 'photransa', inherited?: string): Generator<TaggedText> {
	// On Moegirl, omitted Rubya lang defaults to ja; an explicit blank leaves the text untagged.
	const lang = rule === 'rubya' ? template.getValue('lang') ?? 'ja' : undefined;
	const code = lang?.trim() || inherited;
	const separator = rule === 'rubya' ? /[_、]/u : '_';
	// Both Lua modules use ipairs with blank arguments removed.
	for (let key = 1; ; key++) {
		const value = template.getArg(key)?.lastChild;
		if (!value || !value.text().trim()) {
			break;
		}
		yield* collectAnnotationFields(value, key, code, separator);
	}
}

function* taggedTexts(template: TranscludeToken, rule: TemplateRule, inherited?: string): Generator<TaggedText> {
	switch (rule) {
		case 'lang':
			yield collectArgument(template, 2, template.getValue(1));
			break;
		case 'ruby':
		case 'photrans':
		case 'rubyh':
			yield* taggedReadingPair(template, rule, inherited);
			break;
		case 'photrans2':
			yield collectArgument(template, 1, inherited, '正文');
			yield collectArgument(template, 2, inherited, '注音');
			break;
		case 'rubya':
		case 'photransa':
			yield* taggedAnnotationGroups(template, rule, inherited);
			break;
		default:
			yield collectArgument(template, 1, rule);
	}
}

function hasEnclosingLanguageTemplate(template: TranscludeToken, rules: ReadonlyMap<string, TemplateRule>): boolean {
	for (let parent = template.parentNode; parent; parent = parent.parentNode) {
		if (parent.type === 'template' && rules.has((parent as TranscludeToken).name)) {
			return true;
		}
	}
	return false;
}

type FindingIdentity = Pick<Finding, 'language' | 'template' | 'code' | 'part'>;

function addJapaneseFindings(
	identity: FindingIdentity,
	normal: string,
	text: string[],
	findings: Finding[],
	modelCandidates?: LanguageTagModelCandidate[],
): void {
	if (modelCandidates && text.every((character) => !letter.test(character) || han.test(character))
		&& text.filter((character) => han.test(character)).length >= 4) {
		const { template, code, part } = identity;
		modelCandidates.push({ text: normal, template, code, part });
	}
	const phrases = chinesePhrases
		.map((phrase) => ({ phrase, index: normal.indexOf(phrase) }))
		.filter(({ index }) => index >= 0)
		.sort((a, b) => a.index - b.index);
	if (phrases.length) {
		findings.push({
			...identity,
			reason: '疑似中文词组',
			characters: phrases.map(({ phrase }) => phrase).join('、'),
			snippet: makeSnippet(text, [...normal.slice(0, phrases[0].index)].length),
		});
	}
}

function characterFindingReason(
	language: Language,
	explicit: ReturnType<typeof getExplicitScript>,
	character: string,
): string | undefined {
	// Titles, acronyms and names can include Latin or Greek lettering even alongside a specified CJK script.
	const allowedInline = explicit?.label !== 'Cyrl' && inlineLetters.test(character)
		|| language === 'zh' && bopomofo.test(character);
	const checkScript = letter.test(character) && !neutral.test(character) && !allowedInline;
	const mismatch = explicit && checkScript && !explicit.allowed.test(character);
	const scriptReason = mismatch ? `书写系统与 ${explicit.label} 不符`
		: explicit && language !== 'en' && (kana.test(character) || hangul.test(character)) ? undefined : signals(language, character);
	return scriptReason ?? (language === 'zh' ? getChineseVariantMismatch(explicit?.label, character) : undefined);
}

function addCharacterFindings(identity: FindingIdentity, code: string | undefined, text: string[], findings: Finding[]): void {
	const explicit = getExplicitScript(code);
	const found = new Map<string, { characters: Set<string>; index: number }>();
	if (text.length && code?.trim().toLowerCase() === 'zh') {
		found.set('泛用 zh 标记，可能阻止字词转换', { characters: new Set(), index: 0 });
	}
	for (const [index, character] of text.entries()) {
		const reason = characterFindingReason(identity.language, explicit, character);
		if (!reason) {
			continue;
		}
		const match = found.get(reason) ?? { characters: new Set<string>(), index };
		match.characters.add(character);
		found.set(reason, match);
	}
	for (const [reason, { characters, index }] of found) {
		findings.push({
			...identity,
			reason,
			characters: [...characters].slice(0, 20).join('、'),
			snippet: makeSnippet(text, index),
		});
	}
}

function inspectTaggedText(
	{ code, text: visible, part }: TaggedText,
	rule: TemplateRule,
	name: string,
	findings: Finding[],
	modelCandidates?: LanguageTagModelCandidate[],
): void {
	const language = getLanguageKey(code);
	if (!language) {
		return;
	}
	const normal = visible.normalize('NFC').replace(/\s+/gu, ' ').trim();
	const text = [...normal];
	const identity = { language, template: name.slice('Template:'.length), code: rule === 'lang' ? code?.trim() : undefined, part };
	if (language === 'ja') {
		addJapaneseFindings(identity, normal, text, findings, modelCandidates);
	}
	addCharacterFindings(identity, code, text, findings);
}

export function findSuspiciousLanguageTags(wikitext: string, rules = languageTagRules, modelCandidates?: LanguageTagModelCandidate[], transcluded = false): Finding[] {
	const root = Parser.parse(wikitext, transcluded);
	const findings: Finding[] = [];
	// The AST visits parents first. A key identifies active content, even if its language is unsupported.
	const contexts = new Map<TranscludeToken, string | undefined>();
	for (const template of root.querySelectorAll<TranscludeToken>('template')) {
		const { name } = template;
		const rule = rules.get(name);
		if (!rule || template.closest(skippedContexts) || isHiddenLinkTarget(template)) {
			continue;
		}
		if (!contexts.has(template) && hasEnclosingLanguageTemplate(template, rules)) {
			continue;
		}
		for (const tagged of taggedTexts(template, rule, contexts.get(template))) {
			for (const child of tagged.nested) {
				if (rules.has(child.name)) {
					contexts.set(child, tagged.code);
				}
			}
			inspectTaggedText(tagged, rule, name, findings, modelCandidates);
		}
	}
	return findings;
}

// Encode active wikitext before inserting page labels and excerpts into table cells.
function literal(value: string): string {
	return value.replace(/[^\p{L}\p{M}\p{N} ()（）、…-]/gu, (character) => `&#${character.codePointAt(0)};`);
}

function renderPageLink(title: string): string {
	if (/[\r\n#<>[\]{}|]/u.test(title)) {
		return literal(title);
	}
	const { ns, interwiki } = Parser.normalizeTitle(title);
	const prefix = ns === 6 || ns === 14 || interwiki || title.startsWith('/') ? ':' : '';
	const target = title.replace(/&|'{2,}|~{3,}|_{2,}/gu, literal);
	return `[[${prefix}${target}]]`;
}

export const languageTagReportMarker = '<!-- WikiBots: report-language-tags -->';
export const languageTagVolumeMarker = `${languageTagReportMarker}\n<!-- WikiBots: language-tag-volume -->`;

export const languageTagReportTitle = '萌娘百科:疑似错误语言标记报告';
export const languageTagReportVolumeLimit = 500_000;
const maxVolumeRows = 1_000;
const tableHeading = '{| class="wikitable sortable"\n! 条目 !! 标记、命中原因与片段';
const volumeSuffix = '\n|}';
const reviewInstruction = '请结合原条目的上下文核对，确认误标后请在原条目中修正。';

function renderVolumePrefix(language: Language, index: number, total: number): string {
	const label = languages[language];
	const groupTitle = `${languageTagReportTitle}/${label}`;
	const navigation: string[] = [];
	if (index > 1) {
		navigation.push(`[[${groupTitle}${index - 1}|← 上一卷]]`);
	}
	navigation.push(`[[${languageTagReportTitle}|报告索引]]`);
	if (index < total) {
		navigation.push(`[[${groupTitle}${index + 1}|下一卷 →]]`);
	}
	return `${languageTagVolumeMarker}
* 本页为机器人生成的疑似错误语言标记明细（'''${label}'''，第 ${index}/${total} 卷）。${reviewInstruction}
* ${navigation.join(' ｜ ')}

${tableHeading}
`;
}

export function isLanguageTagVolumeTitle(title: string): boolean {
	const prefix = `${languageTagReportTitle}/`;
	if (!title.startsWith(prefix)) {
		return false;
	}
	const suffix = title.slice(prefix.length);
	return Object.values(languages).some((label) => {
		if (!suffix.startsWith(label)) {
			return false;
		}
		const part = suffix.slice(label.length);
		// Also recognize old unnumbered first volumes and nested continuations for cleanup.
		return /^[1-9]\d*$/u.test(part) || part === '' || /^\/(?:[2-9]|[1-9]\d+)$/u.test(part);
	});
}

function renderLanguageTagEvidence({ language, template, code, part, reason, characters, snippet }: Finding): string {
	return `${languages[language]}（<code>${literal(template)}${code ? `&#124;${literal(code)}` : ''}</code>${part ? ` · ${literal(part)}` : ''}）：${literal(reason)}${characters ? `：${literal(characters)}` : ''}（<code>${literal(snippet)}</code>）`;
}

interface ReportVolume {
	title: string;
	text: string;
	rows: number;
}

function buildLanguageTagVolumes(pages: LanguageTagReportPage[], language: Language): ReportVolume[] {
	const volumeRows: string[][] = [];
	let rows: string[] = [];
	// Each volume contains at least one finding. Reserve a header with both navigation links
	// and enough digits for every possible volume number before packing the table rows.
	const maxVolumes = pages.reduce((count, { findings }) => count + findings.length, 0);
	const overhead = Buffer.byteLength(renderVolumePrefix(language, maxVolumes + 1, maxVolumes + 2) + volumeSuffix);
	let bytes = overhead;
	const flush = (): void => {
		if (rows.length) {
			volumeRows.push(rows);
		}
		rows = [];
		bytes = overhead;
	};
	for (const { pageid, title, findings } of pages) {
		const label = `|-
| ${renderPageLink(title)} || `;
		const evidence = [...new Set(findings.map(renderLanguageTagEvidence))];
		let startedRow = false;
		for (const item of evidence) {
			const toAppend = startedRow ? `<br>${item}` : label + item;
			if (bytes + Buffer.byteLength(toAppend) + 1 > languageTagReportVolumeLimit || !startedRow && rows.length >= maxVolumeRows) {
				flush();
				startedRow = false;
			}
			if (startedRow) {
				rows[rows.length - 1] += toAppend;
				bytes += Buffer.byteLength(toAppend);
				continue;
			}
			const row = label + item;
			bytes += Buffer.byteLength(row) + 1;
			if (bytes > languageTagReportVolumeLimit) {
				throw new Error(`语言标记报告单项超过分页大小上限（pageid=${pageid}）`);
			}
			rows.push(row);
			startedRow = true;
		}
	}
	flush();
	return volumeRows.map((rows, i) => ({
		title: `${languageTagReportTitle}/${languages[language]}${i + 1}`,
		text: renderVolumePrefix(language, i + 1, volumeRows.length) + rows.join('\n') + volumeSuffix,
		rows: rows.length,
	}));
}

export function buildLanguageTagReport(pages: LanguageTagReportPage[], scanStart: string): { index: string; volumes: ReportVolume[] } {
	const grouped = new Map<Language, LanguageTagReportPage[]>();
	const pageIds = new Set<number>();
	for (const { pageid, title, findings } of pages.toSorted((a, b) => a.pageid - b.pageid)) {
		const byLanguage = Map.groupBy(findings, ({ language }) => language);
		for (const [language, entries] of byLanguage) {
			const group = grouped.get(language) ?? [];
			group.push({ pageid, title, findings: entries });
			grouped.set(language, group);
			pageIds.add(pageid);
		}
	}
	const volumes: ReportVolume[] = [];
	const indexRows: string[] = [];
	for (const language of Object.keys(languages) as Language[]) {
		const entries = grouped.get(language);
		if (!entries?.length) {
			continue;
		}
		const label = languages[language];
		const group = buildLanguageTagVolumes(entries, language);
		volumes.push(...group);
		const links = group.map(({ title }, i) => `[[${title}|${group.length === 1 ? label : i + 1}]]`);
		indexRows.push('|-', `| ${label} || ${entries.length} || ${group.length} || ${links.join(' · ')}`);
	}
	const index = [
		languageTagReportMarker,
		`* 本页为机器人生成的疑似错误语言标记报告'''索引'''，明细按语言分卷。${reviewInstruction}`,
		`* 巡查开始时间：${formatCST(scanStart)}`,
		pageIds.size
			? `* 共 ${pageIds.size} 个条目（按条目去重，同一条目可列入多种语言）。`
			: '* 未发现疑似问题。',
		...indexRows.length ? [
			'',
			'{| class="wikitable sortable"',
			'! 语言 !! 涉及条目数 !! 分卷数 !! 明细子页面',
			...indexRows,
			'|}',
		] : [],
		'',
		'[[Category:萌娘百科数据报告]]',
	].join('\n');
	return { index, volumes };
}
