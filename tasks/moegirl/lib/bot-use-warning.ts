import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { fetchReadableRevisionPages, REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import { resolveSiteConfig } from '#lib/config/index.ts';
import type { LinkToken, TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { normalizeDependency, warningRoles, type WarningRole } from './bot-use-warning-scan.ts';

export const warningTemplate = 'Template:Bot use warning';

function normalizeBotAccount(name: string): string {
	return normalizeDependency(`User:${name}`);
}

export function getWarningBotAccounts(): ReadonlyMap<WarningRole, string> {
	const site = resolveSiteConfig('zh');
	const accounts = new Map<WarningRole, string>();
	for (const role of warningRoles) {
		const credentials = site[role];
		const name = credentials?.account || credentials?.name?.split('@', 1)[0];
		if (name) {
			accounts.set(role, normalizeBotAccount(name));
		}
	}
	if (new Set(accounts.values()).size !== warningRoles.length) {
		throw new Error('无法识别萌百中文站配置的四个机器人账号');
	}
	return accounts;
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

function formatAccount(account: string): string {
	return `[[${account}|${account.slice('User:'.length)}]]`;
}

export function buildWarningNotice(pages: readonly WarningReportEntry[]) {
	const entries = [...new Map(pages.map(({ page, desired }) => [page.title, {
		title: page.title, accounts: [...desired].sort(),
	}])).values()].sort((a, b) => a.title.localeCompare(b.title, 'zh'));
	return [
		`以下 ${entries.length} 个 WikiBots 依赖页面未能自动同步 {{tl|Bot use warning}}，请人工检查：`,
		...entries.map(({ title, accounts }) => `* [[:${title}]]：${accounts.map(formatAccount).join('、') || '无'}`),
		'',
		'~~~~',
	].join('\n');
}

function warningTokens(source: string): TranscludeToken[] {
	Parser.config = 'moegirl';
	return Parser.parse(source).querySelectorAll<TranscludeToken>('template')
		.filter((token) => normalizeDependency(token.name) === warningTemplate);
}

function accountItem(item: string): string | undefined {
	const value = item.trim();
	const parsed = Parser.parse(value);
	const nodes = [...parsed.childNodes];
	const node = nodes[0];
	if (nodes.length === 1 && node?.type === 'link') {
		return normalizeDependency((node as LinkToken).name);
	}
	if (nodes.length === 1 && node?.type === 'template') {
		const template = node as TranscludeToken;
		const name = template.getValue(1);
		if (normalizeDependency(template.name) === 'Template:User' && name && template.getAllArgs().length === 1) {
			return normalizeBotAccount(name);
		}
	}
	return /^[\p{L}\p{N}_ -]+$/u.test(value) ? normalizeBotAccount(value) : undefined;
}

type WarningUpdate = { text: string; blocked?: boolean };

/** Edit only whole, unambiguous owned entries. Do not reserialize foreign entries
 * or the rest of the page; annotations and custom markup may belong to someone else. */
export function updateWarningText(source: string, desired: ReadonlySet<string>, owned: ReadonlySet<string>, add: boolean): WarningUpdate {
	const tokens = warningTokens(source);
	if ([...desired].some((name) => !owned.has(name))) {
		throw new Error('不能写入不受管理的机器人账号');
	}
	if (!tokens.length) {
		if (!add || !desired.size) {
			return { text: source };
		}
		const lines = source.split('\n');
		const heading = lines.findIndex((line) => /^\s*==/u.test(line));
		const lastBanner = lines.findLastIndex((line, index) => (heading === -1 || index < heading)
			&& /^\s*(?:\{\{\s*(?:Template:|模板:)?(?:High[ _-]risk|Template[ _-]?Styles|Lua)(?=[|}\s])|<templatestyles\b)/iu.test(line));
		lines.splice(lastBanner + 1, 0, `{{Bot use warning|bots=${[...desired].map(formatAccount).join('、')}}}`);
		return { text: lines.join('\n') };
	}
	const [token] = tokens;
	const args = [...token.getArgs('bot'), ...token.getArgs('bots')];
	if (tokens.length !== 1 || args.length !== 1) {
		return { text: source, blocked: Boolean(desired.size || [...owned].some((name) => tokens.some((item) => String(item).includes(name.slice(5))))) };
	}
	const value = args[0].lastChild;
	const valueText = String(value);
	const start = value.getAbsoluteIndex();
	let position = 0;
	const separators: number[] = [];
	for (const node of value.childNodes) {
		const text = String(node);
		if (node.type === 'text') {
			for (const match of text.matchAll(/[、，,；;\n]/gu)) {
				separators.push(position + match.index);
			}
		}
		position += text.length;
	}
	// Offsets are also used to splice the original bytes back in unchanged.
	if (source.slice(start, start + valueText.length) !== valueText) {
		return { text: source, blocked: true };
	}
	const seen = new Set<string>();
	const kept: Array<{ text: string; sep: string }> = [];
	let previous = -1;
	let changed = false;
	for (const end of [...separators, valueText.length]) {
		const item = valueText.slice(previous + 1, end);
		const account = accountItem(item);
		if (account && owned.has(account)) {
			if (desired.has(account) && !seen.has(account)) {
				seen.add(account);
				kept.push({ text: item, sep: valueText[previous] ?? '' });
			} else {
				changed = true;
			}
		} else {
			const parsed = Parser.parse(item);
			const opaqueOwned = [
				...parsed.querySelectorAll<LinkToken>('link').map(({ name }) => normalizeDependency(name)),
				...parsed.querySelectorAll<TranscludeToken>('template')
					.filter((entry) => normalizeDependency(entry.name) === 'Template:User' && entry.getValue(1))
					.map((entry) => normalizeBotAccount(entry.getValue(1)!)),
			].filter((name) => owned.has(name));
			if (opaqueOwned.some((name) => !desired.has(name))) {
				return { text: source, blocked: true };
			}
			for (const name of opaqueOwned) {
				seen.add(name);
			}
			if (item.trim()) {
				kept.push({ text: item, sep: valueText[previous] ?? '' });
			}
		}
		previous = end;
	}
	for (const account of desired) {
		if (!seen.has(account)) {
			changed = true;
			kept.push({ text: formatAccount(account), sep: '、' });
		}
	}
	if (!changed) {
		return { text: source };
	}
	if (!kept.length && valueText.trim() && token.getAllArgs().length === 1) {
		const index = token.getAbsoluteIndex();
		return { text: source.slice(0, index) + source.slice(index + String(token).length) };
	}
	const replacement = kept.map(({ sep, text }, i) => (i ? sep || '、' : '') + text).join('');
	return { text: source.slice(0, start) + replacement + source.slice(start + valueText.length) };
}

interface RevisionPage extends WarningDependencyPage {
	revisions?: Array<{ revid: number; slots?: { main?: { content?: string } } }>;
}

interface WarningReportEntry {
	page: WarningDependencyPage;
	desired: ReadonlySet<string>;
}

interface EditPlan extends WarningReportEntry {
	revid: number;
	text: string;
}

type TitleMapping = { from: string; to: string };

/** Resolve attribution through the same title redirects as the wiki; IDs are
 * first converted to their source titles so redirect roles are not lost. */
export async function planWarningEdits(
	api: MediaWikiApi,
	references: ReadonlyMap<string, ReadonlySet<WarningRole>>,
	excluded: WarningExclusions = { pages: [], prefixes: [] },
): Promise<{ edits: EditPlan[]; blocked: WarningReportEntry[] }> {
	const skip = dependencyExclusion(excluded);
	const accounts = getWarningBotAccounts();
	const owned = new Set(accounts.values());
	const byTitle = new Map<string, Set<string>>();
	const addRoles = (title: string, roles: ReadonlySet<WarningRole>) => {
		const names = byTitle.get(title) ?? new Set<string>();
		for (const role of roles) {
			names.add(accounts.get(role)!);
		}
		byTitle.set(title, names);
	};
	const queries = dependencyQueries([...references.keys()].filter((name) => !skip(name)));
	async function readInfo(selector: { titles: string[] } | { pageids: string[] }, redirects: boolean) {
		const { data } = await api.post<{
			warnings?: unknown;
			query?: { pages?: WarningDependencyPage[]; normalized?: TitleMapping[]; converted?: TitleMapping[]; redirects?: TitleMapping[] };
		}>({ ...selector, prop: 'info', redirects, formatversion: 2 });
		if (data.warnings || !Array.isArray(data.query?.pages)) {
			throw new Error('萌百未返回完整的依赖页信息');
		}
		return { ...data.query, pages: data.query.pages };
	}
	for (const query of queries) {
		if (query.titles) {
			for (const title of query.titles) {
				addRoles(normalizeDependency(title), references.get(title)!);
			}
		} else {
			for (const page of (await readInfo(query, false)).pages) {
				const id = String(page.pageid);
				if (!skip(page.title) && references.has(id)) {
					addRoles(normalizeDependency(page.title), references.get(id)!);
				}
			}
		}
	}
	const pages = new Map<string, WarningDependencyPage>();
	const wanted = new Map<string, Set<string>>();
	const entries = [...byTitle];
	for (let i = 0; i < entries.length; i += REVISION_CONTENT_BATCH_SIZE) {
		const batch = entries.slice(i, i + REVISION_CONTENT_BATCH_SIZE);
		const info = await readInfo({ titles: batch.map(([title]) => title) }, true);
		const mapping = new Map([...info.normalized ?? [], ...info.converted ?? [], ...info.redirects ?? []].map(({ from, to }) => [
			normalizeDependency(from), normalizeDependency(to),
		]));
		for (const page of info.pages) {
			if (needsWarningCheck(page) && !skip(page.title) && !skip(String(page.pageid))) {
				pages.set(normalizeDependency(page.title), page);
			}
		}
		for (const [title, names] of batch) {
			let target = title;
			const seen = new Set<string>();
			while (mapping.has(target) && !seen.has(target)) {
				seen.add(target);
				target = mapping.get(target)!;
			}
			if (pages.has(target)) {
				const result = wanted.get(target) ?? new Set<string>();
				for (const name of names) {
					result.add(name);
				}
				wanted.set(target, result);
			}
		}
	}

	const doc = (page: WarningDependencyPage) => (page.ns === 10 || page.ns === 828) && !page.title.endsWith('/doc')
		? `${page.title}/doc` : undefined;
	const sourceTitles = [...new Set([...pages.values()].flatMap((page) => [
		...page.contentmodel === 'wikitext' ? [page.title] : [],
		...doc(page) && !skip(doc(page)!) ? [doc(page)!] : [],
	]))];
	const readable = new Map<string, { page: RevisionPage; text: string; revid: number }>();
	for (let i = 0; i < sourceTitles.length; i += REVISION_CONTENT_BATCH_SIZE) {
		for (const page of await fetchReadableRevisionPages<RevisionPage>(api, {
			titles: sourceTitles.slice(i, i + REVISION_CONTENT_BATCH_SIZE),
			prop: 'info|revisions', rvslots: 'main', rvprop: 'ids|content', formatversion: 2,
		})) {
			const revision = page.revisions?.[0];
			const text = revision?.slots?.main?.content;
			if (revision?.revid && typeof text === 'string' && page.contentmodel === 'wikitext'
				&& !skip(page.title) && !skip(String(page.pageid)) && !/^\s*#(?:redirect|重定向|重新導向|重新导向)(?=\s|\[|:)/iu.test(text)) {
				readable.set(normalizeDependency(page.title), { page, revid: revision.revid, text });
			}
		}
	}
	const edits: EditPlan[] = [];
	const blocked: WarningReportEntry[] = [];
	const sourceUsage = new Map<string, Set<string>>();
	for (const [key, desired] of wanted) {
		const page = pages.get(key)!;
		const documentation = doc(page);
		const inline = readable.get(key);
		const standalone = documentation && readable.get(normalizeDependency(documentation));
		if (page.contentmodel === 'wikitext' && !inline || !inline && !standalone) {
			blocked.push({ page, desired });
			continue;
		}
		const inlineWarning = inline && warningTokens(inline.text).length > 0;
		const standaloneWarning = standalone && warningTokens(standalone.text).length > 0;
		if (!inlineWarning && !standalone && documentation || inlineWarning && standaloneWarning) {
			// No safe document to create in, or multiple locations requiring editorial judgment.
			blocked.push({ page, desired });
			continue;
		}
		const chosen = (inlineWarning ? inline : standalone || inline)!;
		const sourceKey = normalizeDependency(chosen.page.title);
		const usage = sourceUsage.get(sourceKey) ?? new Set<string>();
		for (const name of desired) {
			usage.add(name);
		}
		sourceUsage.set(sourceKey, usage);
	}
	for (const [key, desired] of sourceUsage) {
		const source = readable.get(key)!;
		const next = updateWarningText(source.text, desired, owned, true);
		if (next.blocked) {
			blocked.push({ page: source.page, desired });
		} else if (next.text !== source.text) {
			edits.push({ page: source.page, desired, revid: source.revid, text: next.text });
		}
	}
	return { edits, blocked };
}
