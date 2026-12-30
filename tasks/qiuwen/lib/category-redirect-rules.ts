import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { updatePageCategories } from '#lib/wiki/categories.ts';
import { categoryName, literalFieldValue, readParameterFields, replaceLiteralField, updateCategoryParameter } from '#lib/wiki/categoryParameters.ts';
import { applyCategoryRedirectEdits, type CategoryRedirectEdit, type CategoryRedirectRewrite } from '#lib/wiki/categoryRedirectEdits.ts';
import type { ParameterToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import { deniesBotEdit, withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

useQiuwenParser();

const CATEGORY_REDIRECT_TEMPLATE_RE = /^Template:(?:分[类類](?:重定向|重新[导導]向)|Category[ _]redirect|CR|分)$/i;
const CATNAV_TEMPLATE_RE = /^Template:Catnav$/i;
const YESNO_TRUE = new Set(['yes', 'y', 'true', 't', 'on', '是', '开', '開']);
const CAT_NAV_TEMPLATE_RE = /^Template:Cat[ _]nav[ _]10years$/i;
const DECADE_IN_COUNTRY_TEMPLATE_RE = /^Template:Decade[ _]in[ _]country[ _]category$/i;

// The optional prefix also covers the alias 全国重点文物保护单位.
const CULTURAL_RELIC_TEMPLATE_RE = /^Template:(?:全[国國]重[点點])?文物保[护護][单單]位$/u;
const NATIONAL_RELIC_GRADE_RE = /^(?:全国|N|1)$/u;

interface CategoryTemplateRule {
	pattern: RegExp;
	getParams: (tpl: TranscludeToken) => readonly string[];
}

const QIUWEN_CATEGORY_TEMPLATE_RULES: readonly CategoryTemplateRule[] = [
	{
		// {{依分類劃分的年份}} / {{Year by category}} & {{依分類劃分的世紀}}
		pattern: /^Template:(?:依分[类類][划劃]分的(?:年份|世[纪紀])|Year[ _]by[ _]category)$/i,
		getParams: () => ['parent', 'subcat'],
	},
	{
		// {{Cat nav 10years}} -> [[Category:{{{parent|{{{1}}}}}}|{{{year|{{{2}}}}}}]]
		pattern: CAT_NAV_TEMPLATE_RE,
		getParams: (tpl) => tpl.hasArg('parent') ? ['parent'] : ['1'],
	},
	{
		// {{Stub category}} / {{Stub Category}} -> [[Category:{{{category}}}|*{{PAGENAME}}]]
		pattern: /^Template:Stub[ _]category$/i,
		getParams: () => ['category'],
	},
	{
		// {{Asbox}} / Module:Asbox reads category and every category followed by digits.
		pattern: /^Template:Asbox$/i,
		getParams: (tpl) => tpl.getKeys().filter((name) => /^category[0-9]*$/.test(name)),
	},
	{
		// {{Disambiguation}} reads only the first supplied parameter, even when it is empty.
		// Qiuwen direct template redirects and the site-confirmed traditional spelling of 消歧义模板.
		pattern: /^Template:(?:Disambiguation|Disambig|Disamb|Dab|Aimai|消歧[义義](?:模板)?)$/i,
		getParams: (tpl) => ['Cat', 'cat', 'CAT'].filter((name) => tpl.hasArg(name)).slice(0, 1),
	},
	{
		// {{Category2}} / {{Cat2}} & {{Popcat}} -> [[Category:{{{1}}}|...]]
		pattern: /^Template:(?:Category2|Cat2|Popcat)$/i,
		getParams: () => ['1'],
	},
];

/**
 * Extract the target category name (without `Category:` prefix) from a soft-redirect template
 * such as `{{分类重定向|...}}` or `{{Category redirect|...}}`.
 */
export function extractSoftCategoryRedirect(wikitext: string): string | undefined {
	if (!wikitext) {
		return undefined;
	}
	const root = Parser.parse(wikitext);
	for (const tpl of root.querySelectorAll<TranscludeToken>('template')) {
		if (!CATEGORY_REDIRECT_TEMPLATE_RE.test(tpl.name)) {
			continue;
		}
		const rawTarget = tpl.getValue('1')?.trim();
		if (!rawTarget) {
			continue;
		}
		const normalized = Parser.normalizeTitle(rawTarget, 14);
		if (normalized.valid && normalized.ns === 14 && !normalized.interwiki && normalized.fragment === undefined && normalized.main) {
			return normalized.main;
		}
	}
	return undefined;
}

function isInsideUnusedParameter(tpl: TranscludeToken): boolean {
	for (let node = tpl.parentNode; node; node = node.parentNode) {
		if (node.type !== 'parameter-value' || node.parentNode?.type !== 'parameter') {
			continue;
		}
		const arg = node.parentNode as ParameterToken;
		const parent = arg.parentNode;
		if (parent?.type === 'template' && (parent.getArg(arg.name) !== arg
			|| arg.name === '1' && CAT_NAV_TEMPLATE_RE.test(parent.name) && parent.hasArg('parent'))) {
			return true;
		}
	}
	return false;
}

function literalArgument(arg: ParameterToken): string | undefined {
	return literalFieldValue(readParameterFields(arg)[0])?.trim();
}

function firstLiteralArgument(tpl: TranscludeToken, names: readonly string[]): string | undefined {
	const name = names.find((key) => tpl.hasArg(key));
	const arg = name && tpl.getArg(name);
	return arg ? literalArgument(arg) : '';
}

function updateCulturalRelicCategory(
	tpl: TranscludeToken,
	target: string,
	variants: ReadonlySet<string>,
	pageNamespace?: number,
): boolean {
	const grade = firstLiteralArgument(tpl, ['级别', '級別', 'grade']);
	if (grade === undefined) {
		return false;
	}
	const isNational = NATIONAL_RELIC_GRADE_RE.test(grade);
	// Also handle the unqualified default, but do not infer a branch for other grades.
	if (!isNational && (grade !== '' || pageNamespace !== 0
		|| firstLiteralArgument(tpl, ['市/县名', '市/縣名']) !== ''
		|| firstLiteralArgument(tpl, ['省区市', '省區市', '省名']) !== '')) {
		return false;
	}
	// The template's #if tests Cat or cat, even though the category link itself also mentions CAT.
	const name = tpl.hasArg('Cat') ? 'Cat' : 'cat';
	const arg = tpl.getArg(name);
	if (!arg) {
		return false;
	}
	const before = arg.toString();
	updateCategoryParameter(arg, target, variants);
	return !isNational && arg.toString() !== before;
}

function updateDecadeInCountryCategories(tpl: TranscludeToken, target: string, variants: ReadonlySet<string>): void {
	// Reproduce {{DECADE|{{{1}}}{{{2}}}0}} only for literal numeric parameters.
	const getDecadePart = (name: string) => {
		const arg = tpl.getArg(name);
		if (!arg) {
			return undefined;
		}
		const value = literalFieldValue(readParameterFields(arg)[0]);
		return arg.anon ? value : value?.trim();
	};
	const century = getDecadePart('1');
	const decade = getDecadePart('2');
	if (century === undefined || !/^-?\d{0,4}$/.test(century) || decade === undefined || !/^\d$/.test(decade)) {
		return;
	}
	const year = Number(`${century}${decade}0`);
	const prefix = `${year < 0 ? '前' : ''}${Math.abs(year)}年代`;
	const targetName = categoryName(target);
	const normalizedTarget = target.replaceAll('_', ' ').trim();
	const suffix = normalizedTarget.slice(prefix.length).trim();
	if (!targetName || !normalizedTarget.startsWith(prefix) || !suffix) {
		return;
	}
	// Only these parameters independently control one category each. The country argument
	// also controls the navigation, sort keys and several other category memberships.
	for (const name of ['4', '5', '6']) {
		const arg = tpl.getArg(name);
		if (!arg) {
			continue;
		}
		const [field] = readParameterFields(arg);
		const original = literalFieldValue(field);
		if (original === undefined || !original.trim()) {
			continue;
		}
		const current = categoryName(prefix + (arg.anon ? original : original.trim()));
		const leading = arg.anon ? original.match(/^\s*/u)?.[0] ?? '' : '';
		if (current && current !== targetName && variants.has(current) && categoryName(prefix + leading + suffix) === targetName) {
			arg.setValue(replaceLiteralField(field, original, suffix, arg.anon));
		}
	}
}

function hasCatnavFlag(tpl: TranscludeToken, name: string): boolean {
	const arg = tpl.getArg(name);
	if (!arg) {
		return false;
	}
	const value = literalArgument(arg);
	// Do not guess whether an argument needs expansion.
	return value === undefined || YESNO_TRUE.has(value.toLowerCase()) || Number(value) === 1;
}

function catnavParent(tpl: TranscludeToken, currentCategory: string): ParameterToken | undefined {
	if (hasCatnavFlag(tpl, 'auto') || hasCatnavFlag(tpl, 'nocat')) {
		return undefined;
	}
	const keys = tpl.getKeys().filter((name) => /^[1-9]\d*$/.test(name));
	if (!keys.length || keys.some((_, index) => !keys.includes(String(index + 1)))) {
		// Lua's length operator does not reliably identify the last argument of a sparse table.
		return undefined;
	}
	const last = tpl.getArg(String(keys.length));
	const value = last && literalArgument(last);
	if (!value) {
		return undefined;
	}
	// Module:Catnav compares the raw argument to currentTitle.text; it does not normalize
	// underscores or language variants here, and it does not read a named parent argument.
	return value === currentCategory ? tpl.getArg(String(keys.length - 1)) : last;
}

function updateQiuwenTemplate(
	tpl: TranscludeToken,
	target: string,
	variantNames: ReadonlySet<string>,
	currentCategory?: string,
	pageNamespace?: number,
): boolean {
	const catnav = CATNAV_TEMPLATE_RE.test(tpl.name);
	const decade = DECADE_IN_COUNTRY_TEMPLATE_RE.test(tpl.name);
	const relic = CULTURAL_RELIC_TEMPLATE_RE.test(tpl.name);
	const hasSpecialRule = catnav || decade || relic;
	const rule = hasSpecialRule ? undefined : QIUWEN_CATEGORY_TEMPLATE_RULES.find(({ pattern }) => pattern.test(tpl.name));
	if (!hasSpecialRule && !rule) {
		return false;
	}
	if (catnav && !currentCategory || isInsideUnusedParameter(tpl)) {
		return false;
	}
	if (catnav) {
		const parent = catnavParent(tpl, currentCategory!);
		if (parent) {
			const before = parent.toString();
			updateCategoryParameter(parent, target, variantNames);
			return parent.toString() !== before;
		}
	} else if (decade) {
		updateDecadeInCountryCategories(tpl, target, variantNames);
	} else if (relic) {
		return updateCulturalRelicCategory(tpl, target, variantNames, pageNamespace);
	} else if (rule) {
		for (const name of rule.getParams(tpl)) {
			const arg = tpl.getArg(name);
			if (arg) {
				updateCategoryParameter(arg, target, variantNames);
			}
		}
	}
	return false;
}

/**
 * Rewrite category-valued template parameters on Qiuwen templates
 * (`{{依分類劃分的年份}}`/`{{Year by category}}`, `{{依分類劃分的世紀}}`,
 * `{{Catnav}}`, `{{Cat nav 10years}}`, `{{Stub category}}`, `{{Asbox}}`, `{{Disambiguation}}`, `{{Category2}}`/`{{Cat2}}`, `{{Popcat}}`)
 * as well as {{文物保护单位}} and the optional additional memberships in {{Decade in country category}}
 * when they match any variant of the redirected category.
 */
export function updateQiuwenTemplates(
	wikitext: WikiToken,
	target: string,
	variants: Set<string>,
	currentCategory?: string,
	pageNamespace?: number,
): boolean {
	let dependsOnTitle = false;
	const variantNames = new Set(Array.from(variants, categoryName).filter((name) => name !== undefined));
	for (const tpl of wikitext.querySelectorAll<TranscludeToken>('template')) {
		const titleChanged = updateQiuwenTemplate(tpl, target, variantNames, currentCategory, pageNamespace);
		dependsOnTitle ||= titleChanged;
	}
	return dependsOnTitle;
}

export function createQiuwenCategoryRedirectRewrite(
	sourceTitle: string,
	target: string,
	variants: Set<string>,
	directAliases?: ReadonlySet<string>,
): CategoryRedirectRewrite {
	const linkVariants = directAliases?.size ? new Set([...variants, ...directAliases]) : variants;
	return {
		linkDiff: `[[${sourceTitle.replace(/^Category:/, 'Cat:')}]] → [[Cat:${target}]]`,
		apply(wikitext, title, keepCategoryLinks) {
			const page = title ? Parser.normalizeTitle(title) : undefined;
			updatePageCategories(wikitext, target, linkVariants, keepCategoryLinks);
			return updateQiuwenTemplates(wikitext, target, variants, page?.ns === 14 ? page.main : undefined, page?.ns);
		},
	};
}

export async function applyRedirectEdits(
	api: MediaWikiApi,
	contentData: Record<number, CategoryRedirectEdit>,
): Promise<void> {
	await applyCategoryRedirectEdits(api, contentData, {
		site: 'qiuwen',
		concurrency: 1,
		formatSummary: withBotSummary,
		deniesBotEdit,
	});
}
