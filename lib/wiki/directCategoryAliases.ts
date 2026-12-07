import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import type { MwRedirectItem } from '#lib/types/mediawiki.d.ts';
import type { CategoryRedirectMember, CategoryRedirectRewrite } from './categoryRedirectEdits.ts';
import type { CategoryToken, WikiToken } from './parserTypes.ts';

function categoryTitle(value: string) {
	const title = Parser.normalizeTitle(value);
	return title.valid && title.ns === 14 && !title.interwiki && title.fragment === undefined ? title : undefined;
}

const keyOf = (title: string) => categoryTitle(title)?.title;

async function resolveTitles(api: MediaWikiApi, titles: string[]): Promise<Map<string, number | undefined>> {
	// Never follow redirects here: the returned page must be the old category itself.
	const { data } = await api.post<{
		query?: {
			normalized?: MwRedirectItem[];
			converted?: MwRedirectItem[];
			pages?: Array<{ pageid?: number; ns: number; title: string }>;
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
	const pageIds = new Map(query.pages.filter(({ ns }) => ns === 14).map(({ title, pageid }) => [keyOf(title), pageid]));
	return new Map(titles.map((title) => {
		const key = normalized.get(title) ?? title;
		return [title, pageIds.get(converted.get(key) ?? key)];
	}));
}

/** Confirm additional direct-link spellings on the current wiki; share results across one site batch. */
export function createDirectCategoryAliasFinder(api: MediaWikiApi, deniesBotEdit?: (root: WikiToken) => boolean) {
	const requests = new Map<string, Promise<Map<string, number | undefined>>>();
	return async (
		members: readonly CategoryRedirectMember[],
		pageid: number,
		target: string,
		variants: ReadonlySet<string>,
	): Promise<Set<string>> => {
		const known = new Set([keyOf(`Category:${target}`)]);
		const variantLengths = new Set<number>();
		for (const name of variants) {
			const variant = categoryTitle(`Category:${name}`);
			if (variant) {
				known.add(variant.title);
				variantLengths.add([...variant.main.normalize('NFC')].length);
			}
		}
		const candidates = new Set<string>();
		for (const { revisions } of members) {
			const revision = revisions?.[0];
			const content = revision?.content ?? revision?.slots?.main?.content;
			if (!content) {
				continue;
			}
			const root = Parser.parse(content);
			if (deniesBotEdit?.(root)) {
				continue;
			}
			for (const link of root.querySelectorAll<CategoryToken>('category')) {
				const title = categoryTitle(link.name);
				if (title && !known.has(title.title) && variantLengths.has([...title.main.normalize('NFC')].length)) {
					candidates.add(title.title);
				}
			}
		}

		const titles = [...candidates];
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
			return result?.get(title) === pageid ? categoryTitle(title)?.main : undefined;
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
