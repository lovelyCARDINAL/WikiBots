import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import type { MwRedirectItem } from '#lib/types/mediawiki.d.ts';
import { categoryRedirectSource, parseCategoryRedirectSource, type CategoryRedirectMember, type CategoryRedirectRewrite } from './categoryRedirectEdits.ts';
import type { CategoryToken, WikiToken } from './parserTypes.ts';

function categoryTitle(value: string) {
	const title = Parser.normalizeTitle(value);
	return title.valid && title.ns === 14 && !title.interwiki && title.fragment === undefined ? title : undefined;
}

const keyOf = (title: string) => categoryTitle(title)?.getTitle();

async function resolveTitles(api: MediaWikiApi, titles: string[]): Promise<Map<string, string | undefined>> {
	// Match only title conversion, never a redirect to a different category.
	const { data } = await api.post<{
		query?: {
			normalized?: MwRedirectItem[];
			converted?: MwRedirectItem[];
			pages?: unknown[];
		};
	}>({ action: 'query', titles, converttitles: true, formatversion: 2 }, { retry: 50 });
	const query = data?.query;
	if (data?.warnings || !Array.isArray(query?.pages)) {
		throw new Error('站点未完整返回分类标题转换结果');
	}
	const titleMap = (items: readonly MwRedirectItem[] = []) => new Map(
		items.map(({ from, to }) => [keyOf(from), keyOf(to)]),
	);
	const normalized = titleMap(query.normalized);
	const converted = titleMap(query.converted);
	return new Map(titles.map((title) => {
		const key = normalized.get(title) ?? title;
		return [title, converted.get(key) ?? converted.get(title)];
	}));
}

function collectAliasCandidates(
	members: readonly CategoryRedirectMember[],
	target: string,
	variants: ReadonlySet<string>,
	deniesBotEdit?: (root: WikiToken) => boolean,
) {
	const knownVariants = new Set<string>();
	const targetKey = keyOf(`Category:${target}`);
	const variantLengths = new Set<number>();
	for (const name of variants) {
		const variant = categoryTitle(`Category:${name}`);
		if (variant) {
			knownVariants.add(variant.getTitle());
			variantLengths.add([...variant.main.normalize('NFC')].length);
		}
	}
	const candidates = new Set<string>();
	for (const member of members) {
		const content = categoryRedirectSource(member.revisions?.[0]);
		if (!content) {
			continue;
		}
		const root = parseCategoryRedirectSource(content, member.transcludedDoc, deniesBotEdit);
		if (!root) {
			continue;
		}
		for (const link of root.querySelectorAll<CategoryToken>('category')) {
			const title = categoryTitle(link.name);
			if (title && title.getTitle() !== targetKey && !knownVariants.has(title.getTitle()) && variantLengths.has([...title.main.normalize('NFC')].length)) {
				candidates.add(title.getTitle());
			}
		}
	}
	return { knownVariants, titles: [...candidates] };
}

/** Confirm additional direct-link spellings on the current wiki; share results across one site batch. */
export function createDirectCategoryAliasFinder(api: MediaWikiApi, deniesBotEdit?: (root: WikiToken) => boolean) {
	const requests = new Map<string, Promise<Map<string, string | undefined>>>();
	return async (
		members: readonly CategoryRedirectMember[],
		target: string,
		variants: ReadonlySet<string>,
	): Promise<Set<string>> => {
		const { knownVariants, titles } = collectAliasCandidates(members, target, variants, deniesBotEdit);
		for (let i = 0; i < titles.length; i += 50) {
			const batch = titles.slice(i, i + 50).filter((title) => !requests.has(title));
			if (!batch.length) {
				continue;
			}
			const pending = resolveTitles(api, batch).catch((error: unknown) => {
				for (const title of batch) {
					requests.delete(title);
				}
				throw error;
			});
			for (const title of batch) {
				requests.set(title, pending);
			}
			await pending;
		}
		const aliases = await Promise.all(titles.map(async (title) => {
			const result = await requests.get(title);
			const converted = result?.get(title);
			return converted && knownVariants.has(converted) ? categoryTitle(title)?.main : undefined;
		}));
		return new Set(aliases.filter((name) => name !== undefined));
	};
}

/** Keep the ordinary redirect rules as the fast path for each member and old category. */
export async function queueCategoryRedirectWithAliasFallback(
	members: readonly CategoryRedirectMember[],
	makeRewrite: (aliases?: Set<string>) => CategoryRedirectRewrite,
	findAliases: (unmatched: readonly CategoryRedirectMember[]) => Promise<Set<string>>,
	queue: (member: CategoryRedirectMember, rewrite: CategoryRedirectRewrite) => boolean,
): Promise<void> {
	const ordinary = makeRewrite();
	const unmatched = members.filter((member) => !queue(member, ordinary));
	if (!unmatched.length) {
		return;
	}
	const aliases = await findAliases(unmatched);
	if (!aliases.size) {
		return;
	}
	const fallback = makeRewrite(aliases);
	for (const member of unmatched) {
		queue(member, fallback);
	}
}
