import { createHash } from 'node:crypto';
import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import { normalizeDependency } from './bot-use-warning-scan.ts';

export const warningTemplate = 'Template:Bot use warning';

export interface WarningDependencyPage {
	pageid?: number;
	title: string;
	ns: number;
	contentmodel?: string;
	missing?: boolean;
	invalid?: boolean;
}

export function dependencyQueries(dependencies: readonly string[]) {
	const ids: string[] = [];
	const titles: string[] = [];
	for (const reference of new Set(dependencies)) {
		if (/^[1-9]\d*$/u.test(reference)) {
			ids.push(reference);
		} else {
			titles.push(reference);
		}
	}
	return [...titles.length ? [{ titles }] : [], ...ids.length ? [{ pageids: ids }] : []];
}

export function needsWarningCheck(page: WarningDependencyPage): page is WarningDependencyPage & { pageid: number } {
	return !page.missing && !page.invalid && typeof page.pageid === 'number' && page.pageid > 0
		// A warning cannot be transcluded into JSON or an interface resource.
		&& ['wikitext', 'Scribunto'].includes(page.contentmodel ?? '');
}

export interface WarningExclusions {
	pages: readonly string[];
	prefixes: readonly string[];
	patterns?: readonly string[];
}

export function dependencyExclusion({ pages, prefixes, patterns = [] }: WarningExclusions) {
	const exact = new Set(pages.map(normalizeDependency));
	const starts = prefixes.map(normalizeDependency);
	const regexes = patterns.map((pattern) => new RegExp(pattern, 'iu'));
	return (reference: string) => {
		const normalized = normalizeDependency(reference);
		return exact.has(normalized) || starts.some((prefix) => normalized.startsWith(prefix))
			|| regexes.some((pattern) => pattern.test(normalized));
	};
}

async function getMarkedDocumentation(
	api: MediaWikiApi, titles: string[], markedIds: ReadonlySet<number>,
): Promise<Set<string>> {
	const result = new Set<string>();
	type TitleMapping = { from: string; to: string };
	for (let i = 0; i < titles.length; i += 500) {
		const batch = titles.slice(i, i + 500);
		const { data } = await api.post<{
			warnings?: unknown;
			query?: { pages?: WarningDependencyPage[]; normalized?: TitleMapping[]; redirects?: TitleMapping[] };
		}>({ titles: batch, prop: 'info', redirects: true, formatversion: 2 });
		if (data.warnings || !Array.isArray(data.query?.pages)) {
			throw new Error('萌百未返回完整的依赖页文档信息');
		}
		const mappings = new Map([...data.query.normalized ?? [], ...data.query.redirects ?? []].map(({ from, to }) => [
			normalizeDependency(from), normalizeDependency(to),
		]));
		const markedDocuments = new Set(data.query.pages.flatMap(({ pageid, title }) => pageid && markedIds.has(pageid) ? [normalizeDependency(title)] : []));
		for (const title of batch) {
			let target = normalizeDependency(title);
			const seen = new Set<string>();
			while (mappings.has(target) && !seen.has(target)) {
				seen.add(target);
				target = mappings.get(target)!;
			}
			if (markedDocuments.has(target)) {
				result.add(title);
			}
		}
	}
	return result;
}

export async function collectMissingWarnings(
	api: MediaWikiApi, references: readonly string[], excluded: WarningExclusions = { pages: [], prefixes: [] },
): Promise<WarningDependencyPage[]> {
	const skip = dependencyExclusion(excluded);
	const pages = new Map<number, WarningDependencyPage>();
	for (const query of dependencyQueries(references.filter((reference) => !skip(reference)))) {
		const { data } = await api.post<{ warnings?: unknown; query?: { pages?: WarningDependencyPage[] } }>({
			...query, prop: 'info', redirects: true, formatversion: 2,
		});
		if (data.warnings || !Array.isArray(data.query?.pages)) {
			throw new Error('萌百未返回完整的依赖页信息');
		}
		for (const page of data.query.pages) {
			if (page.missing || page.invalid) {
				console.warn(`未找到依赖页：${page.title}`);
			} else if (needsWarningCheck(page) && !skip(String(page.pageid)) && !skip(page.title)) {
				pages.set(page.pageid, page);
			}
		}
	}
	if (!pages.size) {
		return [];
	}
	// The transclusion index covers inline warnings and embedded documentation.
	const markedIds = new Set<number>();
	const markedTitles = new Set<string>();
	for await (const data of paginate<{ warnings?: unknown; query?: { embeddedin?: Array<{ pageid: number; title: string }> } }>(api, {
		list: 'embeddedin', eititle: warningTemplate, eilimit: 'max', formatversion: 2,
	})) {
		if (data.warnings || !Array.isArray(data.query?.embeddedin)) {
			throw new Error('萌百未返回完整的警告模板嵌入名单');
		}
		for (const { pageid, title } of data.query.embeddedin) {
			markedIds.add(pageid);
			markedTitles.add(normalizeDependency(title));
		}
	}

	const docs = new Map<string, number>();
	for (const [id, page] of pages) {
		const doc = `${page.title}/doc`;
		if (markedIds.has(id) || markedTitles.has(normalizeDependency(doc))) {
			pages.delete(id);
		} else if ((page.ns === 10 || page.ns === 828) && !page.title.endsWith('/doc')) {
			docs.set(doc, id);
		}
	}
	// Only check remaining /doc titles, in a batch; a standalone document can itself redirect.
	for (const title of await getMarkedDocumentation(api, [...docs.keys()], markedIds)) {
		pages.delete(docs.get(title)!);
	}
	return [...pages.values()].sort((a, b) => a.title.localeCompare(b.title, 'zh'));
}

export function buildWarningNotice(pages: readonly WarningDependencyPage[]) {
	const ids = pages.map(({ pageid }) => pageid).sort((a, b) => Number(a) - Number(b));
	const marker = `<!-- wikibots-bot-use-warning:${createHash('sha256').update(JSON.stringify(ids)).digest('hex')} -->`;
	const text = [
		marker,
		`以下 ${pages.length} 个 WikiBots 依赖页面未嵌入 {{tl|Bot use warning}}，请检查是否需要补上：`,
		...pages.map(({ title }) => `* [[:${title}]]`),
		'',
		'~~~~',
	].join('\n');
	return { marker, text };
}
