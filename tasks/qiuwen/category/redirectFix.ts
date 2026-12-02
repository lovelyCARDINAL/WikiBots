import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

useQiuwenParser();

const CATEGORY_REDIRECT_TEMPLATE_RE = /^Template:(?:分类重定向|分類重定向|分類重新導向|Category[ _]redirect|CR|分)$/i;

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

export interface CategoryRedirectEdit {
	content: string;
	summary: string;
	revid: number;
}

export async function applyRedirectEdits(
	api: MediaWikiApi,
	contentData: Record<number, CategoryRedirectEdit>,
): Promise<void> {
	await mapLimit(Object.entries(contentData), 5, async ([pageid, { content: text, summary, revid }]) => {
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
