import Parser from 'wikiparser-node';
import type { ConverterToken, ParameterToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import {
	getSupportedLangCodes,
	normalizeConversionRule,
	normalizeGroupName,
	type NormalizedConversionRule,
	type SystemConversionIndex,
} from './helpers.ts';

const ALLOWED_CONVERTER_FLAGS = new Set(['A', 'H', 'S']);
const PREFERRED_TRADITIONAL_VARIANTS = ['zh-tw', 'zh-hant', 'zh-hk', 'zh-mo'];
const ACTIVE_GROUP_PARAM = /^G(?:[1-9]|[12]\d|30)$/;

export interface ProcessNoteTAOptions {
	groupRules: Record<string, string[]>;
	groupAlias: Record<string, string>;
	noteTATemplates?: Iterable<string>;
	systemConversion?: SystemConversionIndex | null;
}

interface NoteTAContext {
	allowedLangs: ReadonlySet<string>;
	groupRules: Record<string, string[]>;
	groupAlias: Record<string, string>;
	systemConversion: SystemConversionIndex | null;
	summaryParts: string[];
	unregisteredGroups: Set<string>;
	activeGroupRules: Set<string>;
	usedGroups: Set<string>;
	seenNoteTARules: Set<string>;
	activeTerms: Set<string>;
	ruleByTerm: Map<string, string | null>;
	usedNumericArgs: WeakMap<TranscludeToken, Set<number>>;
	changed: boolean;
}

function registerRuleTerms(norm: NormalizedConversionRule, ctx: NoteTAContext): void {
	for (const term of norm.terms) {
		const previous = ctx.ruleByTerm.get(term);
		ctx.ruleByTerm.set(term, previous === undefined || previous === norm.normalized ? norm.normalized : null);
		ctx.activeTerms.add(term);
	}
}

function hasConflictingRule(norm: NormalizedConversionRule, ctx: NoteTAContext): boolean {
	return norm.terms.some((term) => ctx.ruleByTerm.has(term) && ctx.ruleByTerm.get(term) !== norm.normalized);
}

function resolveGroupParam(
	arg: ParameterToken,
	rawVal: string,
	ctx: NoteTAContext,
): string | undefined {
	let targetGroup = rawVal;
	if (!Object.hasOwn(ctx.groupRules, targetGroup)) {
		const resolved = ctx.groupAlias[targetGroup] || ctx.groupAlias[normalizeGroupName(targetGroup)];
		const bracketMatch = targetGroup.match(/^\[\[([^\][\n]+)\]\]$/);
		let correction: string;
		if (resolved && Object.hasOwn(ctx.groupRules, resolved)) {
			correction = '修正公共转换组名';
			targetGroup = resolved;
		} else if (bracketMatch && Object.hasOwn(ctx.groupRules, bracketMatch[1])) {
			correction = '修正公共转换组格式';
			targetGroup = bracketMatch[1];
		} else {
			ctx.unregisteredGroups.add(rawVal);
			return;
		}
		// Locate the group in the raw value without mistaking text inside comments for it.
		const rawSource = arg.lastChild.toString();
		const maskedSource = arg.lastChild.childNodes.map((child) => child.type === 'comment' ? ' '.repeat(child.toString().length) : child.toString()).join('');
		const start = maskedSource.length - maskedSource.trimStart().length;
		const end = start + rawVal.length;
		if (maskedSource.trim() !== rawVal || rawSource.slice(start, end) !== rawVal) {
			// No contiguous value to replace without rewriting other markup.
			return;
		}
		arg.setValue(rawSource.slice(0, start) + targetGroup + rawSource.slice(end));
		ctx.summaryParts.push(`${correction}：${rawVal}→${targetGroup}`);
		ctx.changed = true;
	}
	for (const rule of ctx.groupRules[targetGroup] || []) {
		ctx.activeGroupRules.add(rule);
	}
	ctx.usedGroups.add(targetGroup);
	return targetGroup;
}

function getNormalizedConverterRule(conv: WikiToken, allowedLangs: ReadonlySet<string>): NormalizedConversionRule | null {
	const rawRules = conv.childNodes
		.filter((n) => n.type === 'converter-rule')
		.map((n) => n.toString())
		.join(';');
	return normalizeConversionRule(rawRules, allowedLangs);
}

function collectDeletedConverterRules(root: WikiToken, allowedLangs: ReadonlySet<string>): Set<string> {
	const deletedRules = new Set<string>();
	for (const conv of root.querySelectorAll<ConverterToken>('converter')) {
		if (!conv.flags?.has('-')) {
			continue;
		}
		const norm = getNormalizedConverterRule(conv, allowedLangs);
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
	if (norm.sourceTerms) {
		return norm.sourceTerms.length === 1 ? norm.sourceTerms : [];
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
	conv: ConverterToken,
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

function getUsedNumericArgs(tpl: TranscludeToken, ctx: NoteTAContext): Set<number> {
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
	root: WikiToken,
	noteTATokens: TranscludeToken[],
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
		const newTpl = Parser.parse('{{NoteTA\n}}').firstChild as TranscludeToken;
		root.prepend(newTpl, '\n');
		noteTATokens.push(newTpl);
		ctx.usedNumericArgs.set(newTpl, new Set<number>());
		targetTpl = newTpl;
		nextIdx = 1;
	} else if (nextIdx > 30) {
		const newTpl = Parser.parse('{{NoteTA\n}}').firstChild as TranscludeToken;
		targetTpl.after('\n', newTpl);
		noteTATokens.push(newTpl);
		ctx.usedNumericArgs.set(newTpl, new Set<number>());
		targetTpl = newTpl;
		nextIdx = 1;
	}

	targetTpl.setValue(String(nextIdx), norm.normalized.replace(/;$/, ''));
	getUsedNumericArgs(targetTpl, ctx).add(nextIdx);
	ctx.seenNoteTARules.add(norm.normalized);
	registerRuleTerms(norm, ctx);
	ctx.summaryParts.push('将全文转换规则移入NoteTA');
	ctx.changed = true;
}

function hoistOrDeduplicateConverter(
	conv: ConverterToken,
	root: WikiToken,
	deletedRules: Set<string>,
	noteTATokens: TranscludeToken[],
	ctx: NoteTAContext,
): void {
	if (!conv.parentNode || conv.closest('converter') || conv.querySelector('converter')) {
		return;
	}
	const flags = conv.flags ?? new Set<string>();
	for (const flag of flags) {
		if (!ALLOWED_CONVERTER_FLAGS.has(flag)) {
			return;
		}
	}

	const norm = getNormalizedConverterRule(conv, ctx.allowedLangs);
	if (!norm || deletedRules.has(norm.normalized) || hasConflictingRule(norm, ctx)) {
		return;
	}

	const isH = flags.has('H');
	const isA = flags.has('A');
	if (isH || isA) {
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

type LocalRule = { tpl: TranscludeToken; param: string; rule: NormalizedConversionRule };
type ResolvedGroups = Map<string, { group: string; originalName: string }>;

function collectTemplateRules(tpl: TranscludeToken, ctx: NoteTAContext, localRules: LocalRule[]): ResolvedGroups {
	const resolvedGroups = new Map<string, { group: string; originalName: string }>();
	for (const param of tpl.getKeys()) {
		const arg = tpl.getArg(param);
		const value = arg?.value.trim();
		if (!arg || !value) {
			continue;
		}
		if (/^G[1-9]\d*$/.test(param)) {
			const group = resolveGroupParam(arg, value, ctx);
			if (group && ACTIVE_GROUP_PARAM.test(param)) {
				resolvedGroups.set(param, { group, originalName: value });
			}
		} else if (/^(?:[1-9]|[12]\d|30)$/.test(param)) {
			const rule = normalizeConversionRule(value, ctx.allowedLangs);
			if (rule) {
				localRules.push({ tpl, param, rule });
				ctx.seenNoteTARules.add(rule.normalized);
				registerRuleTerms(rule, ctx);
			}
		}
	}
	return resolvedGroups;
}

function deduplicateTemplateGroups(tpl: TranscludeToken, resolvedGroups: ResolvedGroups, ctx: NoteTAContext): void {
	// NoteTA applies groups in numeric order. Keep the last occurrence so an
	// intervening group cannot change the winning conversion after deduplication.
	const keptNames = new Map<string, string>();
	for (const [param, { group, originalName }] of [...resolvedGroups].sort(([left], [right]) => Number(right.slice(1)) - Number(left.slice(1)))) {
		const keptName = keptNames.get(group);
		if (keptName === undefined) {
			keptNames.set(group, originalName);
		} else if (tpl.getArgs(param).size === 1 && !tpl.getArg(param)?.querySelector('comment')) {
			tpl.removeArg(param);
			ctx.summaryParts.push(`移除重复的公共转换组：${originalName}=${keptName}`);
			ctx.changed = true;
		}
	}
}

/**
 * Clean up an article's `{{NoteTA}}` templates, hoist `-{A|...}-`/`-{H|...}-`
 * conversion blocks, and strip redundant inline `-{...}-` conversions when safe.
 */
function processNoteTAArticle(
	content: string,
	{ groupRules, groupAlias, noteTATemplates, systemConversion = null }: ProcessNoteTAOptions,
): { changed: boolean; content: string; summaryParts: string[]; unregisteredGroups: string[]; usedGroups: ReadonlySet<string> } {
	const noteTATemplateSet = new Set(Array.from(noteTATemplates ?? ['Template:NoteTA'], (title) => Parser.normalizeTitle(title).getTitle()));
	const allowedLangs = getSupportedLangCodes();
	const root = Parser.parse(content);
	const ctx: NoteTAContext = {
		allowedLangs,
		groupRules,
		groupAlias,
		systemConversion,
		summaryParts: [],
		unregisteredGroups: new Set<string>(),
		activeGroupRules: new Set<string>(),
		usedGroups: new Set<string>(),
		seenNoteTARules: new Set<string>(),
		activeTerms: new Set<string>(),
		ruleByTerm: new Map<string, string | null>(),
		usedNumericArgs: new WeakMap<TranscludeToken, Set<number>>(),
		changed: false,
	};

	const noteTATokens: TranscludeToken[] = [];
	const localRules: LocalRule[] = [];
	for (const tpl of root.querySelectorAll<TranscludeToken>('template')) {
		if (!noteTATemplateSet.has(tpl.name)) {
			continue;
		}
		noteTATokens.push(tpl);
		const resolvedGroups = collectTemplateRules(tpl, ctx, localRules);
		deduplicateTemplateGroups(tpl, resolvedGroups, ctx);
	}

	for (const rule of ctx.activeGroupRules) {
		const norm = normalizeConversionRule(rule, allowedLangs);
		if (norm) {
			registerRuleTerms(norm, ctx);
		}
	}

	const deletedRules = collectDeletedConverterRules(root, allowedLangs);
	for (const { tpl, param, rule } of localRules) {
		if (ctx.activeGroupRules.has(rule.normalized) && !deletedRules.has(rule.normalized) && !hasConflictingRule(rule, ctx)) {
			tpl.removeArg(param);
			tpl.removeArg(`d${param}`);
			ctx.summaryParts.push('移除与公共转换组重复的NoteTA规则');
			ctx.changed = true;
		}
	}

	for (const conv of root.querySelectorAll<ConverterToken>('converter')) {
		hoistOrDeduplicateConverter(conv, root, deletedRules, noteTATokens, ctx);
	}

	for (const tpl of noteTATokens) {
		if (!tpl.getAllArgs().length) {
			tpl.remove();
			ctx.summaryParts.push('移除空的NoteTA模板');
			ctx.changed = true;
		}
	}

	return {
		changed: ctx.changed,
		content: ctx.changed ? root.toString() : content,
		summaryParts: [...new Set(ctx.summaryParts)],
		unregisteredGroups: [...ctx.unregisteredGroups],
		usedGroups: ctx.usedGroups,
	};
}

export { updateInvalidCGroupTalkPage } from './talkPage.ts';
export { processNoteTAArticle };
