import { createHash } from 'node:crypto';
import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { fetchReadableRevisionPages, REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import { resolveSiteConfig } from '#lib/config/index.ts';
import type { LinkToken, TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { normalizeDependency } from './bot-use-warning-scan.ts';

export const warningTemplate = 'Template:Bot use warning';

const botAccountRoles = ['bot', 'abot', 'ibot', 'sbot'] as const;

function normalizeBotAccount(name: string): string {
	return normalizeDependency(`User:${name}`);
}

export function getWarningBotAccounts(): ReadonlySet<string> {
	const site = resolveSiteConfig('zh');
	const accounts = new Set<string>();
	for (const role of botAccountRoles) {
		const credentials = site[role];
		const name = credentials?.account || credentials?.name?.split('@', 1)[0];
		if (name) {
			accounts.add(normalizeBotAccount(name));
		}
	}
	if (accounts.size !== botAccountRoles.length) {
		throw new Error('无法识别萌百中文站配置的四个机器人账号');
	}
	return accounts;
}

export function hasOwnedBotWarning(source: string, accounts = getWarningBotAccounts()): boolean {
	Parser.config = 'moegirl';
	return Parser.parse(source).querySelectorAll<TranscludeToken>('template').some((template) => {
		if (normalizeDependency(template.name) !== warningTemplate) {
			return false;
		}
		const value = template.getValue('bot') ?? template.getValue('bots');
		if (!value) {
			return false;
		}
		const parsed = Parser.parse(value);
		return parsed.querySelectorAll<LinkToken>('link').some(({ name }) => accounts.has(normalizeDependency(name)))
			|| parsed.querySelectorAll<TranscludeToken>('template').some((link) => {
				const name = link.getValue(1);
				return normalizeDependency(link.name) === 'Template:User' && name !== undefined && accounts.has(normalizeBotAccount(name));
			})
			|| value.split(/[、，,；;\n]/u).some((name) => accounts.has(normalizeBotAccount(name)));
	});
}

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
): Promise<Map<string, number>> {
	const result = new Map<string, number>();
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
		const markedDocuments = new Map(data.query.pages.flatMap(({ pageid, title }) => pageid && markedIds.has(pageid) ? [[normalizeDependency(title), pageid] as const] : []));
		for (const title of batch) {
			let target = normalizeDependency(title);
			const seen = new Set<string>();
			while (mappings.has(target) && !seen.has(target)) {
				seen.add(target);
				target = mappings.get(target)!;
			}
			const pageid = markedDocuments.get(target);
			if (pageid !== undefined) {
				result.set(title, pageid);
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
	const markedTitles = new Map<string, number>();
	for await (const data of paginate<{ warnings?: unknown; query?: { embeddedin?: Array<{ pageid: number; title: string }> } }>(api, {
		list: 'embeddedin', eititle: warningTemplate, eilimit: 'max', formatversion: 2,
	})) {
		if (data.warnings || !Array.isArray(data.query?.embeddedin)) {
			throw new Error('萌百未返回完整的警告模板嵌入名单');
		}
		for (const { pageid, title } of data.query.embeddedin) {
			markedIds.add(pageid);
			markedTitles.set(normalizeDependency(title), pageid);
		}
	}

	const docs = new Map<string, number>();
	const sources = new Map<number, Set<number>>();
	const addSource = (target: number, source: number) => {
		const ids = sources.get(target) ?? new Set<number>();
		ids.add(source);
		sources.set(target, ids);
	};
	for (const [id, page] of pages) {
		if (page.contentmodel === 'wikitext' && markedIds.has(id)) {
			addSource(id, id);
		}
		if ((page.ns === 10 || page.ns === 828) && !page.title.endsWith('/doc')) {
			const doc = `${page.title}/doc`;
			const indexed = markedTitles.get(normalizeDependency(doc));
			if (indexed === undefined) {
				docs.set(doc, id);
			} else {
				addSource(id, indexed);
			}
		}
	}
	// A standalone document can itself redirect. Resolve all remaining /doc titles in batches.
	for (const [title, source] of await getMarkedDocumentation(api, [...docs.keys()], markedIds)) {
		addSource(docs.get(title)!, source);
	}

	interface WarningSource extends WarningDependencyPage {
		revisions?: Array<{ content?: string; slots?: { main?: { content?: string } } }>;
	}
	const read = new Map<number, boolean>();
	const sourceIds = [...new Set([...sources.values()].flatMap((set) => [...set]))];
	const accounts = getWarningBotAccounts();
	for (let i = 0; i < sourceIds.length; i += REVISION_CONTENT_BATCH_SIZE) {
		const responses = await fetchReadableRevisionPages<WarningSource>(api, {
			pageids: sourceIds.slice(i, i + REVISION_CONTENT_BATCH_SIZE).map(String),
			prop: 'revisions', rvslots: 'main', rvprop: 'content', formatversion: 2,
		});
		for (const { pageid, revisions } of responses) {
			const revision = revisions?.[0];
			const content = revision?.slots?.main?.content ?? revision?.content;
			if (pageid && typeof content === 'string') {
				read.set(pageid, hasOwnedBotWarning(content, accounts));
			}
		}
	}
	for (const [id, potentialSources] of sources) {
		if ([...potentialSources].some((source) => read.get(source) === true)) {
			pages.delete(id);
		} else if ([...potentialSources].some((source) => !read.has(source))) {
			console.warn(`无法核对 ${pages.get(id)?.title} 上提示列出的机器人，跳过该页。`);
			pages.delete(id);
		}
	}

	return [...pages.values()].sort((a, b) => a.title.localeCompare(b.title, 'zh'));
}

export function buildWarningNotice(pages: readonly WarningDependencyPage[]) {
	const ids = pages.map(({ pageid }) => pageid).sort((a, b) => Number(a) - Number(b));
	const marker = `<!-- wikibots-bot-use-warning:${createHash('sha256').update(JSON.stringify(ids)).digest('hex')} -->`;
	const text = [
		marker,
		`以下 ${pages.length} 个 WikiBots 依赖页面没有在 {{tl|Bot use warning}} 中列出本项目的机器人，请检查是否需要补上：`,
		...pages.map(({ title }) => `* [[:${title}]]`),
		'',
		'~~~~',
	].join('\n');
	return { marker, text };
}
