import Parser from 'wikiparser-node';
import {
	getGroupNameFromTitle,
	LANG_CODE_RE,
	normalizeConversionRule,
	stripPattern,
} from './index.ts';

Parser.config = 'moegirl';

function stripLuaComments(source: string): string {
	return source.replace(
		/(\[(=*)\[[\s\S]*?\]\2\]|(['"])(?:\\.|(?!\3)[^\\\r\n])*\3)|--\[(=*)\[[\s\S]*?\]\4\]|--[^\r\n]*/g,
		(match: string, literal?: string) => literal ?? '',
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

function readLuaStringAt(source: string, start: number): { value: string; end: number } | null {
	const ch = source[start];
	if (ch === '\'' || ch === '"') {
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
	if (ch === '[') {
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
	return null;
}

function skipWhitespace(source: string, idx: number): number {
	let i = idx;
	while (i < source.length && /\s/.test(source[i])) {
		i++;
	}
	return i;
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
	for (const match of body.matchAll(typeAssignRe)) {
		const valStart = skipWhitespace(body, match.index + match[0].length);
		const str = readLuaStringAt(body, valStart);
		if (str?.value === 'item') {
			return true;
		}
	}
	return false;
}

function parseLuaItemBody(body: string): string | null {
	const ruleAssignRe = /\brule\s*=\s*/g;
	for (const match of body.matchAll(ruleAssignRe)) {
		const valStart = skipWhitespace(body, match.index + match[0].length);
		const str = readLuaStringAt(body, valStart);
		if (str?.value) {
			return normalizeConversionRule(str.value)?.normalized ?? null;
		}
	}

	const parts: string[] = [];
	const keyRe = /\[\s*(['"])([^'"]+)\1\s*\]\s*=\s*/g;
	for (const kv of body.matchAll(keyRe)) {
		if (!LANG_CODE_RE.test(kv[2])) {
			continue;
		}
		const valStart = skipWhitespace(body, kv.index + kv[0].length);
		const str = readLuaStringAt(body, valStart);
		if (str?.value) {
			parts.push(`${kv[2]}:${str.value}`);
		}
	}
	return parts.length >= 2 ? normalizeConversionRule(parts.join(';'))?.normalized ?? null : null;
}

function parseLuaShortItems(cleaned: string): string[] {
	const rules: string[] = [];
	const itemCallRe = /\bItem\s*\(/g;
	for (const match of cleaned.matchAll(itemCallRe)) {
		let pos = skipWhitespace(cleaned, match.index + match[0].length);
		if (cleaned.startsWith('nil', pos)) {
			pos += 3;
		} else if (cleaned.startsWith('false', pos)) {
			pos += 5;
		} else {
			const firstArg = readLuaStringAt(cleaned, pos);
			if (!firstArg) {
				continue;
			}
			pos = firstArg.end;
		}

		pos = skipWhitespace(cleaned, pos);
		if (cleaned[pos] !== ',') {
			continue;
		}
		pos = skipWhitespace(cleaned, pos + 1);
		const secondArg = readLuaStringAt(cleaned, pos);
		if (!secondArg) {
			continue;
		}
		pos = skipWhitespace(cleaned, secondArg.end);
		if (cleaned[pos] !== ')' && cleaned[pos] !== ',') {
			continue;
		}
		const norm = normalizeConversionRule(secondArg.value);
		if (norm) {
			rules.push(norm.normalized);
		}
	}
	return rules;
}

function extractLuaStringCallArgs(cleaned: string, callPrefixRe: RegExp): string[] {
	const results: string[] = [];
	for (const match of cleaned.matchAll(callPrefixRe)) {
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

/**
 * Parse a `Module:CGroup/...` Lua module source to extract conversion items,
 * included group names, and redirect targets.
 */
function parseLuaCGroup(luaSource: string): {
	rules: string[];
	transclusions: string[];
	redirectTo: string | null;
	error: string | null;
} {
	if (!luaSource || typeof luaSource !== 'string') {
		return { rules: [], transclusions: [], redirectTo: null, error: 'Empty module' };
	}

	const cleaned = stripLuaComments(luaSource);
	const redirects = extractLuaStringCallArgs(cleaned, /\breturn\s+require\s*\(/g)
		.filter((target) => /^Module:CGroup\//i.test(target));
	if (redirects.length > 0) {
		return { rules: [], transclusions: [], redirectTo: redirects[0], error: null };
	}

	const transclusions = extractLuaStringCallArgs(cleaned, /\bimport\s*\(/g)
		.map((s) => s.replace(/^Module:CGroup\//i, '').trim())
		.filter(Boolean);

	const rules: string[] = [];
	for (const body of collectLuaTableBlocks(cleaned)) {
		if (!isLuaItemTable(body)) {
			continue;
		}
		const normalized = parseLuaItemBody(body);
		if (normalized) {
			rules.push(normalized);
		}
	}

	rules.push(...parseLuaShortItems(cleaned));

	return {
		rules: [...new Set(rules)],
		transclusions: [...new Set(transclusions)],
		redirectTo: null,
		error: null,
	};
}

function collectWikitextTemplateData(
	tpl: Parser.TranscludeToken,
	rules: string[],
	transclusions: string[],
): void {
	if (/^Template:CGroup\//i.test(tpl.name)) {
		const nameArg = getGroupNameFromTitle(tpl.name);
		if (nameArg && nameArg !== 'core') {
			transclusions.push(nameArg);
		}
	}
	if (!/^Template:CGroup\/core$/i.test(tpl.name) && !/Item$/i.test(tpl.name)) {
		return;
	}
	for (const arg of tpl.getAllArgs()) {
		const norm = normalizeConversionRule(arg.value);
		if (norm) {
			rules.push(norm.normalized);
		}
	}
}

/**
 * Parse a `Template:CGroup/...` or `MediaWiki:Conversiontable/...` wikitext page.
 */
function parseWikitextCGroup(wikitext: string): {
	rules: string[];
	transclusions: string[];
	redirectTo: string | null;
} {
	if (!wikitext) {
		return { rules: [], transclusions: [], redirectTo: null };
	}
	const redirectMatch = wikitext.match(/^\s*#(?:REDIRECT|重定向)\s*\[\[([^\]]+)\]\]/i);
	if (redirectMatch) {
		return { rules: [], transclusions: [], redirectTo: redirectMatch[1].trim() };
	}

	const root = Parser.parse(wikitext);
	const rules: string[] = [];
	const transclusions: string[] = [];

	for (const tpl of root.querySelectorAll<Parser.TranscludeToken>('template')) {
		collectWikitextTemplateData(tpl, rules, transclusions);
	}

	for (const conv of root.querySelectorAll('converter')) {
		const rawRules = conv.childNodes
			.filter((n) => n.type === 'converter-rule')
			.map((n) => n.toString())
			.join(';');
		const norm = normalizeConversionRule(rawRules);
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
	const words = new Set<string>();
	for (const rule of rules) {
		const norm = normalizeConversionRule(rule);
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

function collectBulletVocabularies(line: string, vocab: Set<string>): void {
	const trimmed = line.trim();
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
		if (from) {
			vocab.add(from);
		}
		if (to) {
			vocab.add(to);
		}
	}
}

/**
 * Parse a `MediaWiki:Conversiontable/*` system conversion page.
 */
function parseSystemConversionTable(wikitext: string): {
	rules: string[];
	vocabularies: string[];
	transclusions: string[];
	redirectTo: string | null;
} {
	if (!wikitext) {
		return { rules: [], vocabularies: [], transclusions: [], redirectTo: null };
	}
	const base = parseWikitextCGroup(wikitext);
	if (base.redirectTo) {
		return { ...base, vocabularies: [] };
	}

	const vocab = new Set(extractVocabularies(base.rules));
	const stripped = stripPattern(wikitext, /<!--[\s\S]*?-->/g);
	for (const line of stripped.split(/\r?\n/)) {
		collectBulletVocabularies(line, vocab);
	}

	return {
		rules: base.rules,
		vocabularies: [...vocab].sort(),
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
