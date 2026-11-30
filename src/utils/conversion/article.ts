import Parser from 'wikiparser-node';
import {
	normalizeConversionRule,
	normalizeGroupName,
	type NormalizedConversionRule,
	type SystemConversionIndex,
} from './index.ts';

Parser.config = 'moegirl';

const ALLOWED_CONVERTER_FLAGS = new Set(['A', 'H', 'S']);
const PREFERRED_TRADITIONAL_VARIANTS = ['zh-tw', 'zh-hant', 'zh-hk'];

export interface ProcessNoteTAOptions {
	groupRules: Record<string, string[]>;
	groupAlias: Record<string, string>;
	noteTATemplates?: Iterable<string>;
	systemConversion?: SystemConversionIndex | null;
}

interface NoteTAContext {
	groupRules: Record<string, string[]>;
	groupAlias: Record<string, string>;
	systemConversion: SystemConversionIndex | null;
	summaryParts: string[];
	unregisteredGroups: Set<string>;
	activeGroupRules: Set<string>;
	seenNoteTARules: Set<string>;
	activeTerms: Set<string>;
	usedNumericArgs: WeakMap<Parser.TranscludeToken, Set<number>>;
	changed: boolean;
}

function normalizeTemplateTitle(title: string): string {
	return Parser.normalizeTitle(title).title.replace(/_/g, ' ').toLowerCase();
}

function addRuleTermsToSet(norm: NormalizedConversionRule, activeTerms: Set<string>): void {
	for (const term of norm.terms) {
		if (term) {
			activeTerms.add(term);
		}
	}
}

function resolveGroupParam(
	tpl: Parser.TranscludeToken,
	paramName: string,
	rawVal: string,
	ctx: NoteTAContext,
): void {
	let targetGroup = rawVal;
	if (!(targetGroup in ctx.groupRules)) {
		const resolved = ctx.groupAlias[targetGroup] || ctx.groupAlias[normalizeGroupName(targetGroup)];
		const bracketMatch = targetGroup.match(/^\[\[([^\][\n]+)\]\]$/);
		if (resolved && resolved in ctx.groupRules) {
			tpl.setValue(paramName, resolved);
			ctx.summaryParts.push(`修正公共转换组名：${rawVal}→${resolved}`);
			targetGroup = resolved;
			ctx.changed = true;
		} else if (bracketMatch && bracketMatch[1] in ctx.groupRules) {
			tpl.setValue(paramName, bracketMatch[1]);
			ctx.summaryParts.push(`修正公共转换组格式：${rawVal}→${bracketMatch[1]}`);
			targetGroup = bracketMatch[1];
			ctx.changed = true;
		} else {
			ctx.unregisteredGroups.add(rawVal);
			return;
		}
	}
	for (const rule of ctx.groupRules[targetGroup] || []) {
		ctx.activeGroupRules.add(rule);
	}
}

function pruneRedundantNumericRules(tpl: Parser.TranscludeToken, ctx: NoteTAContext): void {
	for (const arg of tpl.getAllArgs()) {
		const paramName = String(arg.name || '').trim();
		if (!/^\d+$/.test(paramName)) {
			continue;
		}
		const norm = normalizeConversionRule(arg.value || '');
		if (!norm) {
			continue;
		}
		if (!ctx.activeGroupRules.has(norm.normalized) && !ctx.seenNoteTARules.has(norm.normalized)) {
			ctx.seenNoteTARules.add(norm.normalized);
			addRuleTermsToSet(norm, ctx.activeTerms);
			continue;
		}
		tpl.removeArg?.(paramName);
		tpl.removeArg?.(`d${paramName}`);
		if (tpl.hasArg?.(paramName)) {
			tpl.setValue(paramName, '');
		}
		ctx.summaryParts.push('移除与公共转换组重复的NoteTA规则');
		ctx.changed = true;
	}
}

function processSingleNoteTA(tpl: Parser.TranscludeToken, ctx: NoteTAContext): void {
	for (const arg of tpl.getAllArgs()) {
		const paramName = String(arg.name || '').trim();
		const rawVal = (arg.value || '').trim();
		if (rawVal && /^G\d+$/i.test(paramName)) {
			resolveGroupParam(tpl, paramName, rawVal, ctx);
		}
	}
	pruneRedundantNumericRules(tpl, ctx);
}

function getNormalizedConverterRule(conv: Parser.Token): NormalizedConversionRule | null {
	const rawRules = conv.childNodes
		.filter((n) => n.type === 'converter-rule')
		.map((n) => n.toString())
		.join(';');
	return normalizeConversionRule(rawRules);
}

function collectDeletedConverterRules(root: Parser.Token): Set<string> {
	const deletedRules = new Set<string>();
	for (const conv of root.querySelectorAll<Parser.ConverterToken>('converter')) {
		if (!conv.flags?.has('-')) {
			continue;
		}
		const norm = getNormalizedConverterRule(conv);
		if (norm) {
			deletedRules.add(norm.normalized);
		}
	}
	return deletedRules;
}

function pieceMatchesConversionRule(testPiece: string, fullPiece: string, activeTerms: Set<string>): boolean {
	for (const term of activeTerms) {
		if (term.includes(testPiece) && fullPiece.includes(term)) {
			return true;
		}
	}
	return false;
}

function getReplacementCandidates(norm: NormalizedConversionRule): string[] {
	if (norm.singleTerm) {
		return [norm.singleTerm];
	}
	if (norm.unidirectional) {
		const sources = new Set<string>();
		for (const seg of norm.normalized.split(';').filter(Boolean)) {
			const arrowIdx = seg.indexOf('=>');
			if (arrowIdx === -1) {
				continue;
			}
			const lhs = seg.slice(0, arrowIdx).trim();
			const colonIdx = lhs.indexOf(':');
			const src = colonIdx > 0 ? lhs.slice(colonIdx + 1).trim() : lhs;
			if (src) {
				sources.add(src);
			}
		}
		return sources.size === 1 ? [...sources] : [];
	}

	const candidates: string[] = [];
	for (const lang of PREFERRED_TRADITIONAL_VARIANTS) {
		if (norm.map[lang]) {
			candidates.push(norm.map[lang]);
		}
	}
	for (const word of Object.values(norm.map)) {
		if (word && !candidates.includes(word)) {
			candidates.push(word);
		}
	}
	return candidates;
}

function isSafeToStrip(
	convertTo: string,
	prevPiece: string,
	nextPiece: string,
	ctx: NoteTAContext,
): boolean {
	const sys = ctx.systemConversion;
	if (!sys || sys.keys.size === 0) {
		return false;
	}
	const fullPiece = `${prevPiece}${convertTo}${nextPiece}`;
	if (prevPiece) {
		const leftBoundary = `${prevPiece.slice(-1)}${convertTo.slice(0, 1)}`;
		if (pieceMatchesConversionRule(leftBoundary, fullPiece, ctx.activeTerms)) {
			return false;
		}
	}
	if (nextPiece) {
		const rightBoundary = `${convertTo.slice(-1)}${nextPiece.slice(0, 1)}`;
		if (pieceMatchesConversionRule(rightBoundary, fullPiece, ctx.activeTerms)) {
			return false;
		}
	}

	let convertToStartIndex = prevPiece.length;
	let windowPiece = fullPiece;
	if (convertToStartIndex >= sys.maxKeyLength) {
		windowPiece = windowPiece.slice(convertToStartIndex - sys.maxKeyLength + 1);
		convertToStartIndex = sys.maxKeyLength - 1;
	}

	while (convertToStartIndex + convertTo.length > 0 && windowPiece.length > 0) {
		for (
			let testPiece = windowPiece.slice(0, sys.maxKeyLength);
			testPiece.length > 0 && testPiece.length > convertToStartIndex;
			testPiece = testPiece.slice(0, -1)
		) {
			if (sys.keys.has(testPiece) && !pieceMatchesConversionRule(testPiece, fullPiece, ctx.activeTerms)) {
				return false;
			}
		}
		windowPiece = windowPiece.slice(1);
		convertToStartIndex--;
	}
	return true;
}

function findSafeReplacement(
	conv: Parser.ConverterToken,
	norm: NormalizedConversionRule,
	ctx: NoteTAContext,
): string | null {
	if (!ctx.systemConversion || ctx.systemConversion.keys.size === 0) {
		return null;
	}
	const prevNode = conv.previousSibling;
	const nextNode = conv.nextSibling;
	const prevPiece = prevNode?.type === 'text' ? prevNode.data : '';
	const nextPiece = nextNode?.type === 'text' ? nextNode.data : '';

	for (const candidate of getReplacementCandidates(norm)) {
		if (isSafeToStrip(candidate, prevPiece, nextPiece, ctx)) {
			return candidate;
		}
	}
	return null;
}

function getUsedNumericArgs(tpl: Parser.TranscludeToken, ctx: NoteTAContext): Set<number> {
	let used = ctx.usedNumericArgs.get(tpl);
	if (!used) {
		used = new Set<number>();
		for (const arg of tpl.getAllArgs()) {
			const name = String(arg.name || '').trim();
			if (/^\d+$/.test(name)) {
				used.add(Number.parseInt(name, 10));
			}
		}
		ctx.usedNumericArgs.set(tpl, used);
	}
	return used;
}

function appendRuleToNoteTA(
	root: Parser.Token,
	noteTATokens: Parser.TranscludeToken[],
	norm: NormalizedConversionRule,
	ctx: NoteTAContext,
): void {
	let targetTpl = noteTATokens[noteTATokens.length - 1] ?? null;
	let nextIdx = 1;

	if (targetTpl) {
		const used = getUsedNumericArgs(targetTpl, ctx);
		while (used.has(nextIdx) || targetTpl.hasArg?.(String(nextIdx))) {
			nextIdx++;
		}
	}

	if (!targetTpl) {
		const newTpl = Parser.parse('{{NoteTA\n}}').firstChild as Parser.TranscludeToken;
		root.prepend(newTpl, '\n');
		noteTATokens.push(newTpl);
		ctx.usedNumericArgs.set(newTpl, new Set<number>());
		targetTpl = newTpl;
		nextIdx = 1;
	} else if (nextIdx > 30) {
		const newTpl = Parser.parse('{{NoteTA\n}}').firstChild as Parser.TranscludeToken;
		targetTpl.after('\n', newTpl);
		noteTATokens.push(newTpl);
		ctx.usedNumericArgs.set(newTpl, new Set<number>());
		targetTpl = newTpl;
		nextIdx = 1;
	}

	targetTpl.setValue(String(nextIdx), norm.normalized.replace(/;$/, ''));
	getUsedNumericArgs(targetTpl, ctx).add(nextIdx);
	ctx.seenNoteTARules.add(norm.normalized);
	addRuleTermsToSet(norm, ctx.activeTerms);
	ctx.summaryParts.push('将全文转换规则移入NoteTA');
	ctx.changed = true;
}

function hoistOrDeduplicateConverter(
	conv: Parser.ConverterToken,
	root: Parser.Token,
	deletedRules: Set<string>,
	noteTATokens: Parser.TranscludeToken[],
	ctx: NoteTAContext,
): void {
	const flags = conv.flags ?? new Set<string>();
	for (const flag of flags) {
		if (!ALLOWED_CONVERTER_FLAGS.has(flag)) {
			return;
		}
	}

	const norm = getNormalizedConverterRule(conv);
	if (!norm) {
		return;
	}

	const isH = flags.has('H');
	const isA = flags.has('A');
	if (isH || isA) {
		if (deletedRules.has(norm.normalized)) {
			return;
		}
		const alreadyCovered = ctx.activeGroupRules.has(norm.normalized) || ctx.seenNoteTARules.has(norm.normalized);
		if (!alreadyCovered) {
			appendRuleToNoteTA(root, noteTATokens, norm, ctx);
		}
		if (isH) {
			conv.remove();
			ctx.summaryParts.push(alreadyCovered ? '移除与NoteTA重复的全文转换' : '将H转换移入NoteTA');
			ctx.changed = true;
			return;
		}
		const safeText = findSafeReplacement(conv, norm, ctx);
		conv.replaceWith(safeText !== null ? safeText : `-{${norm.normalized}}-`);
		ctx.summaryParts.push('移除与NoteTA重复的全文转换');
		ctx.changed = true;
		return;
	}

	if (!ctx.activeGroupRules.has(norm.normalized) && !ctx.seenNoteTARules.has(norm.normalized)) {
		return;
	}
	const safeText = findSafeReplacement(conv, norm, ctx);
	if (safeText !== null) {
		conv.replaceWith(safeText);
		ctx.summaryParts.push('移除与NoteTA重复的内文转换');
		ctx.changed = true;
	}
}

/**
 * Clean up an article's `{{NoteTA}}` templates, hoist `-{A|...}-`/`-{H|...}-`
 * conversion blocks, and strip redundant inline `-{...}-` conversions when safe.
 */
function processNoteTAArticle(
	content: string,
	{ groupRules, groupAlias, noteTATemplates, systemConversion = null }: ProcessNoteTAOptions,
): { changed: boolean; content: string; summaryParts: string[]; unregisteredGroups: string[] } {
	const templateList = noteTATemplates ?? ['Template:NoteTA'];
	const noteTATemplateSet = new Set(
		[...templateList].map(normalizeTemplateTitle),
	);
	const root = Parser.parse(content);
	const ctx: NoteTAContext = {
		groupRules,
		groupAlias,
		systemConversion,
		summaryParts: [],
		unregisteredGroups: new Set<string>(),
		activeGroupRules: new Set<string>(),
		seenNoteTARules: new Set<string>(),
		activeTerms: new Set<string>(),
		usedNumericArgs: new WeakMap<Parser.TranscludeToken, Set<number>>(),
		changed: false,
	};

	const noteTATokens: Parser.TranscludeToken[] = [];
	for (const tpl of root.querySelectorAll<Parser.TranscludeToken>('template')) {
		if (!noteTATemplateSet.has(normalizeTemplateTitle(tpl.name))) {
			continue;
		}
		processSingleNoteTA(tpl, ctx);
		noteTATokens.push(tpl);
	}

	for (const rule of ctx.activeGroupRules) {
		const norm = normalizeConversionRule(rule);
		if (norm) {
			addRuleTermsToSet(norm, ctx.activeTerms);
		}
	}

	const deletedRules = collectDeletedConverterRules(root);
	for (const conv of root.querySelectorAll<Parser.ConverterToken>('converter')) {
		hoistOrDeduplicateConverter(conv, root, deletedRules, noteTATokens, ctx);
	}

	for (const tpl of noteTATokens) {
		if (!tpl.getAllArgs().length) {
			tpl.remove();
			ctx.changed = true;
		}
	}

	return {
		changed: ctx.changed,
		content: ctx.changed ? root.toString() : content,
		summaryParts: [...new Set(ctx.summaryParts)],
		unregisteredGroups: [...ctx.unregisteredGroups],
	};
}

export { updateInvalidCGroupTalkPage } from './talkPage.ts';
export { processNoteTAArticle };
