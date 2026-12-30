import Parser from 'wikiparser-node';
import type { ConverterToken, RedirectTargetToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import {
	getGroupNameFromTitle,
	getSupportedLangCodes,
	isSupportedLangCode,
	normalizeConversionRule,
	stripPattern,
} from './helpers.ts';

function stripLuaComments(source: string): string {
	return source.replace(
		/(\[(=*)\[[\s\S]*?\]\2\]|(['"])(?:\\.|(?!\3)[^\\\r\n])*\3)|--\[(=*)\[[\s\S]*?\]\4\]|--[^\r\n]*/g,
		(match: string, literal?: string) => literal ?? match.replace(/[^\r\n]+/g, ' '),
	);
}

function unescapeLuaQuoted(raw: string): string {
	return raw.replace(/\\(.)/g, (_, ch: string) => {
		switch (ch) {
			case 'n':
				return '\n';
			case 'r':
				return '\r';
			case 't':
				return '\t';
			default:
				return ch;
		}
	});
}

type LuaString = { value: string; end: number };

function readLuaQuotedString(source: string, start: number, ch: string): LuaString | null {
	let i = start + 1;
	while (i < source.length) {
		const c = source[i];
		if (c === '\\') {
			i += 2;
			continue;
		}
		if (c === ch) {
			return { value: unescapeLuaQuoted(source.slice(start + 1, i)), end: i + 1 };
		}
		if (c === '\r' || c === '\n') {
			return null;
		}
		i++;
	}
	return null;
}

function readLuaLongString(source: string, start: number): LuaString | null {
	const openMatch = source.slice(start).match(/^\[(=*)\[/);
	if (!openMatch) {
		return null;
	}
	const eq = openMatch[1];
	const closeTag = `]${eq}]`;
	const contentStart = start + openMatch[0].length;
	const closeIdx = source.indexOf(closeTag, contentStart);
	if (closeIdx === -1) {
		return null;
	}
	return {
		value: source.slice(contentStart, closeIdx).replace(/^\r?\n/, ''),
		end: closeIdx + closeTag.length,
	};
}

function readLuaStringAt(source: string, start: number): LuaString | null {
	const ch = source[start];
	if (ch === '\'' || ch === '"') {
		return readLuaQuotedString(source, start, ch);
	}
	return ch === '[' ? readLuaLongString(source, start) : null;
}

function skipWhitespace(source: string, idx: number): number {
	let i = idx;
	while (i < source.length && /\s/.test(source[i])) {
		i++;
	}
	return i;
}

function readLuaStringExpression(source: string, start: number): { value: string; end: number } | null {
	let literal = readLuaStringAt(source, start);
	if (!literal) {
		return null;
	}
	let { value } = literal;
	let end = skipWhitespace(source, literal.end);
	while (source.startsWith('..', end)) {
		literal = readLuaStringAt(source, skipWhitespace(source, end + 2));
		if (!literal) {
			return null;
		}
		value += literal.value;
		end = skipWhitespace(source, literal.end);
	}
	return { value, end };
}

function maskLuaStrings(source: string): string {
	return source.replace(/\[(=*)\[[\s\S]*?\]\1\]|(['"])(?:\\.|(?!\2)[^\\\r\n])*\2/g, (literal) => '#'.repeat(literal.length));
}

function collectLuaTableBlocks(source: string): string[] {
	const blocks: string[] = [];
	const stack: Array<{ start: number; hasNested: boolean }> = [];
	let i = 0;

	while (i < source.length) {
		const ch = source[i];
		if (ch === '\'' || ch === '"' || ch === '[' && /^\[=*\[/.test(source.slice(i))) {
			const str = readLuaStringAt(source, i);
			if (str) {
				i = str.end;
				continue;
			}
		}
		if (ch === '{') {
			if (stack.length > 0) {
				stack[stack.length - 1].hasNested = true;
			}
			stack.push({ start: i, hasNested: false });
		} else if (ch === '}' && stack.length > 0) {
			const open = stack.pop()!;
			if (!open.hasNested) {
				blocks.push(source.slice(open.start + 1, i));
			}
		}
		i++;
	}

	return blocks;
}

function isLuaItemTable(body: string): boolean {
	const typeAssignRe = /\btype\s*=\s*/g;
	for (const match of maskLuaStrings(body).matchAll(typeAssignRe)) {
		const valStart = skipWhitespace(body, match.index + match[0].length);
		const str = readLuaStringAt(body, valStart);
		if (str?.value === 'item') {
			return true;
		}
	}
	return false;
}

function parseLuaItemBody(body: string, allowedLangs: ReadonlySet<string>): string | null {
	const code = maskLuaStrings(body);
	const match = /\brule\s*=\s*/.exec(code);
	if (match) {
		const valStart = skipWhitespace(body, match.index + match[0].length);
		const str = readLuaStringExpression(body, valStart);
		return str && (str.end === body.length || /[,;]/.test(body[str.end]))
			? normalizeConversionRule(str.value, allowedLangs)?.normalized ?? null
			: null;
	}

	const parts: string[] = [];
	const keyRe = /\[\s*(['"])([^'"]+)\1\s*\]\s*=\s*/g;
	for (const kv of body.matchAll(keyRe)) {
		if (code[kv.index] !== '[' || !isSupportedLangCode(kv[2], allowedLangs)) {
			continue;
		}
		const valStart = skipWhitespace(body, kv.index + kv[0].length);
		const str = readLuaStringExpression(body, valStart);
		if (!str || str.end < body.length && !/[,;]/.test(body[str.end])) {
			return null;
		}
		if (str.value) {
			parts.push(`${kv[2]}:${str.value}`);
		}
	}
	return parts.length >= 2 ? normalizeConversionRule(parts.join(';'), allowedLangs)?.normalized ?? null : null;
}

function readShortItemRule(cleaned: string, start: number): string | null {
	let pos = start;
	if (cleaned.startsWith('nil', pos)) {
		pos += 3;
	} else if (cleaned.startsWith('false', pos)) {
		pos += 5;
	} else {
		const firstArg = readLuaStringExpression(cleaned, pos);
		if (!firstArg) {
			return null;
		}
		pos = firstArg.end;
	}
	pos = skipWhitespace(cleaned, pos);
	if (cleaned[pos] !== ',') {
		return null;
	}
	const secondArg = readLuaStringExpression(cleaned, skipWhitespace(cleaned, pos + 1));
	if (!secondArg) {
		return null;
	}
	pos = skipWhitespace(cleaned, secondArg.end);
	return cleaned[pos] === ')' || cleaned[pos] === ',' ? secondArg.value : null;
}

function parseLuaShortItems(cleaned: string, code: string, allowedLangs: ReadonlySet<string>): string[] {
	const rules: string[] = [];
	const itemCallRe = /\bItem\s*\(/g;
	for (const match of code.matchAll(itemCallRe)) {
		const rawRule = readShortItemRule(cleaned, skipWhitespace(cleaned, match.index + match[0].length));
		const norm = rawRule === null ? null : normalizeConversionRule(rawRule, allowedLangs);
		if (norm) {
			rules.push(norm.normalized);
		}
	}
	return rules;
}

function extractLuaImports(cleaned: string, code: string): string[] {
	const results: string[] = [];
	for (const match of code.matchAll(/\bimport\s*\(/g)) {
		const argStart = skipWhitespace(cleaned, match.index + match[0].length);
		const str = readLuaStringAt(cleaned, argStart);
		if (!str) {
			continue;
		}
		const after = skipWhitespace(cleaned, str.end);
		if (cleaned[after] === ')') {
			results.push(str.value.trim());
		}
	}
	return results;
}

function getWikiRedirect(root: WikiToken): string | null {
	return root.querySelector<RedirectTargetToken>('redirect-target')?.link.toString() ?? null;
}

function getLuaRedirect(cleaned: string): { target: string; loadsTarget: boolean } | null {
	const requireCall = cleaned.match(/^\s*return\s+require\b\s*/);
	if (requireCall) {
		let start = requireCall[0].length;
		const parenthesized = cleaned[start] === '(';
		if (parenthesized) {
			start = skipWhitespace(cleaned, start + 1);
		}
		const literal = readLuaStringAt(cleaned, start);
		if (literal && /^Module:CGroup\//i.test(literal.value.trim())
			&& (parenthesized ? /^\s*\)\s*;?\s*$/ : /^\s*;?\s*$/).test(cleaned.slice(literal.end))) {
			return { target: literal.value.trim(), loadsTarget: true };
		}
	}
	const namedTable = cleaned.match(/^\s*return\s*\{\s*name\s*=\s*/);
	if (namedTable) {
		const literal = readLuaStringAt(cleaned, namedTable[0].length);
		if (literal?.value.trim() && /^\s*[,;]?\s*\}\s*;?\s*$/.test(cleaned.slice(literal.end))) {
			return { target: `Module:CGroup/${literal.value.trim()}`, loadsTarget: false };
		}
	}
	return null;
}

// Both NoteTA implementations fall back to a template if the Lua data has no content.
function hasReturnedContentTable(code: string): boolean {
	const lastReturn = [...code.matchAll(/\breturn\s*\{/g)].at(-1);
	if (!lastReturn) {
		return false;
	}
	let depth = 1;
	let hasContent = false;
	for (let i = lastReturn.index + lastReturn[0].length; i < code.length; i++) {
		if (!hasContent && depth === 1 && /[{,;]/.test(code[i - 1]) && /^\s*content\s*=\s*\{/.test(code.slice(i))) {
			hasContent = true;
		}
		if (code[i] === '{') {
			depth++;
		} else if (code[i] === '}' && --depth === 0) {
			return hasContent && /^\s*;?\s*$/.test(code.slice(i + 1));
		}
	}
	return false;
}

/**
 * Parse a `Module:CGroup/...` Lua module source to extract conversion items,
 * included group names, and redirect targets.
 */
function parseLuaCGroup(luaSource: string): {
	rules: string[];
	transclusions: string[];
	redirectTo: string | null;
	error: string | null;
	loadsTarget?: boolean;
	hasNoteTAContent?: boolean;
} {
	if (!luaSource || typeof luaSource !== 'string') {
		return { rules: [], transclusions: [], redirectTo: null, error: 'Empty module' };
	}

	const cleaned = stripLuaComments(luaSource);
	const wikiRedirect = /^\s*#/.test(luaSource) ? getWikiRedirect(Parser.parse(luaSource)) : null;
	const luaRedirect = getLuaRedirect(cleaned);
	const redirectTo = wikiRedirect ?? luaRedirect?.target;
	if (redirectTo) {
		return { rules: [], transclusions: [], redirectTo, error: null, loadsTarget: !wikiRedirect && luaRedirect?.loadsTarget };
	}

	const code = maskLuaStrings(cleaned);
	const transclusions = extractLuaImports(cleaned, code)
		.map((s) => s.replace(/^Module:CGroup\//i, '').trim())
		.filter(Boolean);

	const allowedLangs = getSupportedLangCodes();
	const rules: string[] = [];
	for (const body of collectLuaTableBlocks(cleaned)) {
		if (!isLuaItemTable(body)) {
			continue;
		}
		const normalized = parseLuaItemBody(body, allowedLangs);
		if (normalized) {
			rules.push(normalized);
		}
	}

	rules.push(...parseLuaShortItems(cleaned, code, allowedLangs));

	return {
		rules: [...new Set(rules)],
		transclusions: [...new Set(transclusions)],
		redirectTo: null,
		hasNoteTAContent: hasReturnedContentTable(code),
		error: !/\breturn\b/.test(code) || !rules.length && !transclusions.length && !/\breturn\s*\{/.test(code)
			? '无法识别的转换组模块'
			: null,
	};
}

function collectWikitextTemplateData(
	tpl: TranscludeToken,
	rules: string[],
	transclusions: string[],
	allowedLangs: ReadonlySet<string>,
): void {
	if (/^Template:CGroup\//i.test(tpl.name)) {
		const nameArg = getGroupNameFromTitle(tpl.name);
		if (nameArg && nameArg !== 'core') {
			transclusions.push(nameArg);
		}
	}
	if (/^Template:CGroup\/core$/i.test(tpl.name)) {
		for (const param of tpl.getKeys()) {
			if (/^[1-9]\d*$/.test(param)) {
				const rule = normalizeConversionRule(tpl.getArg(param)?.value ?? '', allowedLangs);
				if (rule) {
					rules.push(rule.normalized);
				}
			}
		}
		return;
	}
	if (!/^Template:(?:CItem(?:Hidden)?|CI|CNoteA)$/i.test(tpl.name)
		|| tpl.getArg('display')?.value.trim().toLowerCase() === 'yes') {
		return;
	}
	const value = tpl.getArg('1')?.value.replace(/\{\{\s*=\s*\}\}/g, '=') ?? '';
	const rule = normalizeConversionRule(value, allowedLangs);
	if (rule) {
		rules.push(rule.normalized);
	}
}

/**
 * Parse a `Template:CGroup/...` or `MediaWiki:Conversiontable/...` wikitext page.
 */
function parseWikitextCGroup(wikitext: string, transcluded = true): {
	rules: string[];
	transclusions: string[];
	redirectTo: string | null;
} {
	if (!wikitext) {
		return { rules: [], transclusions: [], redirectTo: null };
	}
	const root = Parser.parse(wikitext, transcluded);
	const redirectTo = getWikiRedirect(root);
	if (redirectTo) {
		return { rules: [], transclusions: [], redirectTo };
	}
	const allowedLangs = getSupportedLangCodes();
	const rules: string[] = [];
	const transclusions: string[] = [];

	for (const tpl of root.querySelectorAll<TranscludeToken>('template')) {
		collectWikitextTemplateData(tpl, rules, transclusions, allowedLangs);
	}

	for (const conv of root.querySelectorAll<ConverterToken>('converter')) {
		if (!(conv.flags.has('A') || conv.flags.has('H'))
			|| [...conv.flags].some((flag) => !['A', 'H', 'S'].includes(flag))
			|| conv.closest('converter') || conv.querySelector('converter')) {
			continue;
		}
		const rawRules = conv.childNodes
			.filter((n) => n.type === 'converter-rule')
			.map((n) => n.toString())
			.join(';');
		const norm = normalizeConversionRule(rawRules, allowedLangs);
		if (norm) {
			rules.push(norm.normalized);
		}
	}

	return {
		rules: [...new Set(rules)],
		transclusions: [...new Set(transclusions)],
		redirectTo: null,
	};
}

/**
 * Extract all individual vocabulary terms from an array of normalized conversion rules.
 */
function extractVocabularies(rules: string[]): string[] {
	const allowedLangs = getSupportedLangCodes();
	const words = new Set<string>();
	for (const rule of rules) {
		const norm = normalizeConversionRule(rule, allowedLangs);
		if (!norm) {
			continue;
		}
		for (const word of norm.terms) {
			if (word) {
				words.add(word);
			}
		}
	}
	return [...words].sort();
}

function collectProjectRules(line: string, variant: string, rules: Set<string>, allowedLangs: ReadonlySet<string>): void {
	const trimmed = line.replace(/\/\/.*$/, '').trim().replace(/^-\{\s*|\s*\}-$/g, '');
	if (!trimmed.startsWith('*')) {
		return;
	}
	for (const segment of trimmed.replace(/^\*+\s*/, '').split(';')) {
		const arrowIdx = segment.indexOf('=>');
		if (arrowIdx === -1) {
			continue;
		}
		const from = segment.slice(0, arrowIdx).trim();
		const to = segment.slice(arrowIdx + 2).trim();
		const rule = from && to && normalizeConversionRule(`${from}=>${variant}:${to}`, allowedLangs);
		if (rule) {
			rules.add(rule.normalized);
		}
	}
}

/**
 * Parse a `MediaWiki:Conversiontable/*` system conversion page.
 */
function parseSystemConversionTable(wikitext: string, variant: string): {
	rules: string[];
	vocabularies: string[];
	transclusions: string[];
	redirectTo: string | null;
} {
	if (!wikitext) {
		return { rules: [], vocabularies: [], transclusions: [], redirectTo: null };
	}
	const base = parseWikitextCGroup(wikitext, false);
	if (base.redirectTo) {
		return { ...base, vocabularies: [] };
	}

	const allowedLangs = getSupportedLangCodes();
	const rules = new Set(base.rules);
	const stripped = stripPattern(wikitext, /<!--[\s\S]*?-->/g);
	for (const line of stripped.split(/\r?\n/)) {
		collectProjectRules(line, variant, rules, allowedLangs);
	}

	return {
		rules: [...rules],
		vocabularies: extractVocabularies([...rules]),
		transclusions: base.transclusions,
		redirectTo: null,
	};
}

export {
	extractVocabularies,
	parseLuaCGroup,
	parseWikitextCGroup,
	parseSystemConversionTable,
};
