import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import type { ParameterToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import { withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

useQiuwenParser();

const CATEGORY_REDIRECT_TEMPLATE_RE = /^Template:(?:分类重定向|分類重定向|分類重新導向|Category[ _]redirect|CR|分)$/i;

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
		pattern: /^Template:Cat[ _]nav[ _]10years$/i,
		getParams: (tpl) => tpl.hasArg('parent') ? ['parent'] : ['1'],
	},
	{
		// {{Stub category}} / {{Stub Category}} -> [[Category:{{{category}}}|*{{PAGENAME}}]]
		pattern: /^Template:Stub[ _]category$/i,
		getParams: () => ['category'],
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

function updateCategoryParameter(arg: ParameterToken, target: string, targetName: string, variantNames: ReadonlySet<string>): void {
	const parts: Array<{ text: string; comment?: string }> = [];
	for (const node of arg.lastChild.childNodes) {
		if (node.type === 'text') {
			parts.push({ text: node.data });
		} else if (node.type === 'comment') {
			parts.push({ text: '', comment: node.toString() });
		} else if (node.type === 'magic-word' && node.name === '=') {
			parts.push({ text: '=' });
		} else {
			return;
		}
	}
	const text = parts.map((part) => part.text).join('');
	const value = text.trim();
	if (!value) {
		return;
	}
	// The template supplies the namespace, so colons in the parameter belong to the category name.
	const normalized = Parser.normalizeTitle(`Category:${value}`);
	if (!normalized.valid || normalized.fragment !== undefined || normalized.title === targetName || !variantNames.has(normalized.title)) {
		return;
	}

	// Replace the visible text while keeping comments at their original offsets where possible.
	const start = text.length - text.trimStart().length;
	const end = [...text.trimEnd()].length;
	const targetChars = [...target];
	let offset = 0;
	const replacement = parts.map(({ text: literal, comment }) => {
		if (comment !== undefined) {
			return comment;
		}
		const partStart = offset;
		const { length } = [...literal];
		offset += length;
		if (offset <= start || partStart >= end) {
			return literal;
		}
		const leading = literal.slice(0, Math.max(0, start - partStart));
		const trailing = literal.slice(literal.length - Math.max(0, offset - end));
		const name = targetChars.slice(Math.max(0, partStart - start), offset >= end ? undefined : offset - start).join('');
		return leading + (arg.anon ? name.replaceAll('=', '{{=}}') : name) + trailing;
	}).join('');
	arg.setValue(replacement);
}

/**
 * Rewrite category-valued template parameters on Qiuwen templates
 * (`{{依分類劃分的年份}}`/`{{Year by category}}`, `{{依分類劃分的世紀}}`,
 * `{{Cat nav 10years}}`, `{{Stub category}}`, `{{Category2}}`/`{{Cat2}}`, `{{Popcat}}`)
 * when they match any variant of the redirected category.
 */
export function updateQiuwenTemplates(wikitext: WikiToken, target: string, variants: Set<string>): void {
	const targetName = Parser.normalizeTitle(`Category:${target}`).title;
	const variantNames = new Set(Array.from(variants, (item) => Parser.normalizeTitle(`Category:${item}`).title));
	for (const tpl of wikitext.querySelectorAll<TranscludeToken>('template')) {
		const rule = QIUWEN_CATEGORY_TEMPLATE_RULES.find(({ pattern }) => pattern.test(tpl.name));
		if (!rule) {
			continue;
		}
		const paramNames = new Set(rule.getParams(tpl));
		for (const arg of tpl.getAllArgs()) {
			if (paramNames.has(arg.name)) {
				updateCategoryParameter(arg, target, targetName, variantNames);
			}
		}
	}
}

export interface CategoryRedirectEdit {
	content: string;
	summary: string;
	revid: number;
}

export async function applyRedirectEdits(
	api: MediaWikiApi,
	contentData: Record<number, CategoryRedirectEdit>,
): Promise<void> {
	await mapLimit(Object.entries(contentData), 1, async ([pageid, { content: text, summary, revid }]) => {
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			pageid,
			text,
			baserevid: revid,
			summary: withBotSummary(summary),
			minor: true,
			bot: true,
			nocreate: true,
			watchlist: 'nochange',
		}, { retry: 50, noCache: true, skipEditConflict: true });
	});
}
