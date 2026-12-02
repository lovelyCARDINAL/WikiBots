import type { MediaWikiApi } from 'wiki-saikou';
import Parser, {
	type CategoryToken,
	type Token,
	type TranscludeToken,
} from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

useQiuwenParser();

const CATEGORY_REDIRECT_TEMPLATE_RE = /^Template:(?:分类重定向|分類重定向|分類重新導向|Category[ _]redirect|CR|分)$/i;

function removeCategory(category: CategoryToken): void {
	const prev = category.previousSibling;
	const next = category.nextSibling;
	const atLineStart = !prev || prev.type === 'text' && /\n$/.test(prev.data);
	if (atLineStart && next?.type === 'text' && next.data.startsWith('\n')) {
		next.replaceData(next.data.slice(1));
	}
	category.remove();
}

export async function fetchPaginatedPages<T>(api: MediaWikiApi, params: Record<string, string>): Promise<T[]> {
	const result: T[] = [];
	for await (const data of paginate<{ query?: { pages?: Record<string, T> } }>(api, params, { retry: 50 })) {
		if (data?.query?.pages) {
			result.push(...Object.values(data.query.pages));
		}
	}
	return result;
}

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
		const normalized = Parser.normalizeTitle(
			/^(?:Category|分类|分類):/i.test(rawTarget) ? rawTarget : `Category:${rawTarget}`,
		);
		if (normalized.valid && normalized.ns === 14 && normalized.main) {
			return normalized.main;
		}
	}
	return undefined;
}

export function updatePageCategories(wikitext: Token, target: string, variant: Set<string>): void {
	const targetName = Parser.normalizeTitle(`Category:${target}`).title;
	const variantNames = new Set(Array.from(variant, (item) => Parser.normalizeTitle(`Category:${item}`).title));
	const categories = wikitext.querySelectorAll<CategoryToken>('category');
	let targetCategory = categories.find((cat) => Parser.normalizeTitle(cat.name).title === targetName);
	for (const category of categories) {
		if (!variantNames.has(Parser.normalizeTitle(category.name).title)) {
			continue;
		}
		if (targetCategory) {
			if (!targetCategory.sortkey && category.sortkey) {
				targetCategory.setSortkey(category.sortkey);
			}
			removeCategory(category);
		} else {
			category.setTarget(`Category:${target}`);
			targetCategory = category;
		}
	}
}

export async function applyRedirectEdits(
	api: MediaWikiApi,
	contentData: Record<number, { content?: string; summary?: string }>,
): Promise<void> {
	await Promise.all(Object.entries(contentData).map(async ([pageid, { content: text, summary }]) => {
		if (!text || !summary) {
			return;
		}
		await safePostWithToken(api, 'csrf', {
			action: 'edit',
			pageid,
			text,
			summary: withBotSummary(summary),
			minor: true,
			bot: true,
			nocreate: true,
			watchlist: 'nochange',
		}, { retry: 50, noCache: true });
	}));
}
