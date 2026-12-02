import type { MediaWikiApi } from 'wiki-saikou';
import { resolveSiteConfig } from '#lib/config/index.ts';

export const BOT_SUMMARY_PREFIX = '[Bot] ';

/**
 * Prepend `[Bot] ` to edit summaries for wikis without a dedicated `Bot` change tag.
 */
export function withBotSummary(summary: string): string {
	return summary.startsWith(BOT_SUMMARY_PREFIX) ? summary : `${BOT_SUMMARY_PREFIX}${summary}`;
}

/**
 * Resolve the configured Qiuwen bot account username (without bot-password `@suffix`).
 */
export function getQiuwenBotAccount(): string | undefined {
	const { bot } = resolveSiteConfig('qiuwen');
	const raw = bot?.account || bot?.name;
	if (!raw) {
		return undefined;
	}
	const atIndex = raw.indexOf('@');
	const account = (atIndex === -1 ? raw : raw.slice(0, atIndex)).trim();
	return account || undefined;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Build a `{{Nobots}}` / `{{Bots}}` opt-out matcher for whitespace-stripped wikitext.
 */
export function buildNoBotsRegex(botName = getQiuwenBotAccount()): RegExp {
	const denyTargets = botName ? `(?:${escapeRegExp(botName.replace(/\s+/g, ''))}|all)` : 'all';
	return new RegExp(`\\{\\{(?:[Nn]obots|[Bb]ots\\|(?:allow=none|deny=[^}]*${denyTargets}))\\}\\}`);
}

/**
 * Fetch and parse a JSON configuration wiki page, returning `fallback` when missing or invalid.
 */
export async function fetchConfigJson<T>(
	api: MediaWikiApi,
	title: string,
	fallback: T,
): Promise<T> {
	try {
		const { data } = await api.post<{
			query?: { pages?: Record<string, { missing?: boolean; revisions?: Array<{ content?: string }> }> };
		}>({
			prop: 'revisions',
			titles: title,
			rvprop: 'content',
		}, { retry: 15 });
		const page = Object.values(data?.query?.pages || {})[0];
		const raw = page?.revisions?.[0]?.content;
		if (!raw || page?.missing) {
			return fallback;
		}
		return JSON.parse(raw) as T;
	} catch (err) {
		console.warn(`Failed to load ${title}, using defaults:`, err instanceof Error ? err.message : String(err));
		return fallback;
	}
}
