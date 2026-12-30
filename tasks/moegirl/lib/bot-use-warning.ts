import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { fetchReadableRevisionPages, REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import { resolveSiteConfig } from '#lib/config/index.ts';
import type { LinkToken, ParameterToken, TranscludeToken } from '#lib/wiki/parserTypes.ts';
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
	redirect?: boolean;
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

const retiredBot = normalizeBotAccount('cewbot');

function readWarningList(value: ParameterToken['lastChild']) {
	const valueText = String(value);
	const start = value.getAbsoluteIndex();
	// Leave the surrounding whitespace in place, including an empty list's closing newline.
	const contentStart = Math.max(0, valueText.search(/\S/u));
	const contentEnd = valueText.trimEnd().length;
	let position = 0;
	const separators: number[] = [];
	for (const node of value.childNodes) {
		const text = String(node);
		if (node.type === 'text') {
			for (const match of text.matchAll(/[、，,；;\n]/gu)) {
				const index = position + match.index;
				if (index >= contentStart && index < contentEnd) {
					separators.push(index);
				}
			}
		}
		position += text.length;
	}
	return { valueText, start, contentStart, contentEnd, separators };
}

function opaqueManagedAccounts(item: string, owned: ReadonlySet<string>): string[] {
	const parsed = Parser.parse(item);
	return [
		...parsed.querySelectorAll<LinkToken>('link').map(({ name }) => normalizeDependency(name)),
		...parsed.querySelectorAll<TranscludeToken>('template')
			.filter((entry) => normalizeDependency(entry.name) === 'Template:User' && entry.getValue(1))
			.map((entry) => normalizeBotAccount(entry.getValue(1)!)),
	].filter((name) => owned.has(name) || name === retiredBot);
}

function decideWarningItem(
	item: string,
	desired: ReadonlySet<string>,
	owned: ReadonlySet<string>,
	seen: Set<string>,
): 'keep' | 'remove' | 'skip' | 'blocked' {
	const account = accountItem(item);
	if (account && (owned.has(account) || account === retiredBot)) {
		if (desired.has(account) && !seen.has(account)) {
			seen.add(account);
			return 'keep';
		}
		return 'remove';
	}
	const opaqueOwned = opaqueManagedAccounts(item, owned);
	if (opaqueOwned.some((name) => !desired.has(name))) {
		return 'blocked';
	}
	for (const name of opaqueOwned) {
		seen.add(name);
	}
	return item.trim() ? 'keep' : 'skip';
}

function planWarningList(
	{ valueText, contentStart, contentEnd, separators }: ReturnType<typeof readWarningList>,
	desired: ReadonlySet<string>,
	desiredAccounts: string[],
	owned: ReadonlySet<string>,
): { replacement?: string; blocked?: boolean } {
	const seen = new Set<string>();
	const kept: Array<{ text: string; sep: string }> = [];
	let previous = contentStart - 1;
	let changed = false;
	for (const end of [...separators, contentEnd]) {
		const item = valueText.slice(previous + 1, end);
		const decision = decideWarningItem(item, desired, owned, seen);
		if (decision === 'blocked') {
			return { blocked: true };
		}
		if (decision === 'keep') {
			kept.push({ text: item, sep: valueText[previous] ?? '' });
		} else if (decision === 'remove') {
			changed = true;
		}
		previous = end;
	}
	for (const account of desiredAccounts) {
		if (!seen.has(account)) {
			changed = true;
			kept.push({ text: formatAccount(account), sep: '、' });
		}
	}
	if (!changed) {
		return {};
	}
	const replacement = kept.map(({ sep, text }, i) => (i ? sep || '、' : '') + text).join('');
	return { replacement };
}

function insertWarningList(source: string, token: TranscludeToken, desiredAccounts: string[]): WarningUpdate {
	if (!desiredAccounts.length) {
		return { text: source };
	}
	const start = token.getAbsoluteIndex();
	const tokenText = String(token);
	if (!tokenText.endsWith('}}') || source.slice(start, start + tokenText.length) !== tokenText) {
		return { text: source, blocked: true };
	}
	const insertAt = start + tokenText.length - 2;
	return { text: `${source.slice(0, insertAt) }|bots=${desiredAccounts.map(formatAccount).join('、')}${ source.slice(insertAt)}` };
}

/** Only edit the account list of an existing warning. Unrelated accounts and
 * markup remain untouched, including when the last obsolete account is removed. */
export function updateWarningText(source: string, desired: ReadonlySet<string>, owned: ReadonlySet<string>): WarningUpdate {
	const tokens = warningTokens(source);
	const desiredAccounts = [...desired].sort();
	if (desiredAccounts.some((name) => !owned.has(name))) {
		throw new Error('不能写入不受管理的机器人账号');
	}
	if (tokens.length !== 1) {
		return { text: source, blocked: desired.size > 0 };
	}
	const [token] = tokens;
	const args = [...token.getArgs('bot'), ...token.getArgs('bots')];
	if (args.length > 1 || token.getArg('1')) {
		return { text: source, blocked: true };
	}
	if (!args.length) {
		return insertWarningList(source, token, desiredAccounts);
	}
	const value = args[0].lastChild;
	const list = readWarningList(value);
	const { valueText, start, contentStart, contentEnd } = list;
	// Offsets are also used to splice the original bytes back in unchanged.
	if (source.slice(start, start + valueText.length) !== valueText) {
		return { text: source, blocked: true };
	}
	const { replacement, blocked } = planWarningList(list, desired, desiredAccounts, owned);
	if (blocked) {
		return { text: source, blocked: true };
	}
	if (replacement === undefined) {
		return { text: source };
	}
	return { text: source.slice(0, start + contentStart) + replacement + source.slice(start + contentEnd) };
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
type InfoPage = WarningDependencyPage | { pageid: number; missing: true };

async function readWarningInfo(api: MediaWikiApi, selector: { titles: string[] } | { pageids: string[] }, redirects: boolean) {
	const { data } = await api.post<{
		warnings?: unknown;
		query?: { pages?: InfoPage[]; normalized?: TitleMapping[]; converted?: TitleMapping[]; redirects?: TitleMapping[] };
	}>({ ...selector, prop: 'info', redirects, formatversion: 2 });
	if (data.warnings || !Array.isArray(data.query?.pages)) {
		throw new Error('萌百未返回完整的依赖页信息');
	}
	const pages = data.query.pages.filter((page): page is WarningDependencyPage => !page.missing && 'title' in page && typeof page.title === 'string');
	return { ...data.query, pages };
}

async function resolveReferenceTitles(
	api: MediaWikiApi,
	references: ReadonlyMap<string, ReadonlySet<WarningRole>>,
	accounts: ReadonlyMap<WarningRole, string>,
	skip: (reference: string) => boolean,
) {
	const byTitle = new Map<string, Set<string>>();
	const addRoles = (title: string, roles: ReadonlySet<WarningRole>) => {
		const names = byTitle.get(title) ?? new Set<string>();
		for (const role of roles) {
			names.add(accounts.get(role)!);
		}
		byTitle.set(title, names);
	};
	const queries = dependencyQueries([...references.keys()].filter((name) => !skip(name)));

	for (const query of queries) {
		if (query.titles) {
			for (const title of query.titles) {
				addRoles(normalizeDependency(title), references.get(title)!);
			}
			continue;
		}
		for (let i = 0; i < query.pageids.length; i += REVISION_CONTENT_BATCH_SIZE) {
			const pageids = query.pageids.slice(i, i + REVISION_CONTENT_BATCH_SIZE);
			for (const page of (await readWarningInfo(api, { pageids }, false)).pages) {
				const roles = references.get(String(page.pageid));
				if (roles && !page.invalid && !skip(page.title)) {
					addRoles(normalizeDependency(page.title), roles);
				}
			}
		}
	}
	return byTitle;
}

function followTitleMapping(title: string, mapping: ReadonlyMap<string, string>): string {
	let target = title;
	const seen = new Set<string>();
	while (mapping.has(target) && !seen.has(target)) {
		seen.add(target);
		target = mapping.get(target)!;
	}
	return target;
}

async function resolveWarningPages(
	api: MediaWikiApi,
	references: ReadonlyMap<string, ReadonlySet<WarningRole>>,
	accounts: ReadonlyMap<WarningRole, string>,
	skip: (reference: string) => boolean,
) {
	const byTitle = await resolveReferenceTitles(api, references, accounts, skip);
	const pages = new Map<string, WarningDependencyPage>();
	const wanted = new Map<string, Set<string>>();
	const entries = [...byTitle];
	for (let i = 0; i < entries.length; i += REVISION_CONTENT_BATCH_SIZE) {
		const batch = entries.slice(i, i + REVISION_CONTENT_BATCH_SIZE);
		const info = await readWarningInfo(api, { titles: batch.map(([title]) => title) }, true);
		const mapping = new Map([...info.normalized ?? [], ...info.converted ?? [], ...info.redirects ?? []].map(({ from, to }) => [
			normalizeDependency(from), normalizeDependency(to),
		]));
		for (const page of info.pages) {
			if (needsWarningCheck(page) && !skip(page.title) && !skip(String(page.pageid))) {
				pages.set(normalizeDependency(page.title), page);
			}
		}
		for (const [title, names] of batch) {
			const target = followTitleMapping(title, mapping);
			if (pages.has(target)) {
				const result = wanted.get(target) ?? new Set<string>();
				for (const name of names) {
					result.add(name);
				}
				wanted.set(target, result);
			}
		}
	}
	return { pages, wanted };
}

interface ReadableWarningSource {
	page: RevisionPage;
	text: string;
	revid: number;
}

async function readWarningSources(
	api: MediaWikiApi,
	pages: ReadonlyMap<string, WarningDependencyPage>,
	doc: (page: WarningDependencyPage) => string | undefined,
	skip: (reference: string) => boolean,
) {
	const sourceTitles = [...new Set([...pages.values()].flatMap((page) => {
		const documentation = doc(page);
		return [...page.contentmodel === 'wikitext' ? [page.title] : [], ...documentation ? [documentation] : []];
	}))];
	const readable = new Map<string, ReadableWarningSource>();
	// A missing or ineligible page is distinct from an unreadable one.
	const withoutWarningSource = new Set<string>();
	for (let i = 0; i < sourceTitles.length; i += REVISION_CONTENT_BATCH_SIZE) {
		for (const page of await fetchReadableRevisionPages<RevisionPage>(api, {
			titles: sourceTitles.slice(i, i + REVISION_CONTENT_BATCH_SIZE),
			prop: 'info|revisions', rvslots: 'main', rvprop: 'ids|content', formatversion: 2,
		})) {
			const key = normalizeDependency(page.title);
			const revision = page.revisions?.[0];
			const text = revision?.slots?.main?.content;
			const unavailable = page.missing || page.redirect || page.contentmodel && page.contentmodel !== 'wikitext';
			const excluded = skip(page.title) || skip(String(page.pageid));
			const redirectText = typeof text === 'string' && /^\s*#(?:redirect|重定向|重新導向|重新导向)(?=\s|\[|:)/iu.test(text);
			if (unavailable || excluded || redirectText) {
				withoutWarningSource.add(key);
			} else if (revision?.revid && typeof text === 'string' && page.contentmodel === 'wikitext') {
				readable.set(key, { page, revid: revision.revid, text });
			}
		}
	}
	return { readable, withoutWarningSource };
}

function chooseWarningSource(
	page: WarningDependencyPage,
	key: string,
	{ readable, withoutWarningSource }: Awaited<ReturnType<typeof readWarningSources>>,
	doc: (page: WarningDependencyPage) => string | undefined,
): ReadableWarningSource | undefined {
	const documentation = doc(page);
	const docKey = documentation && normalizeDependency(documentation);
	const inline = readable.get(key);
	const standalone = docKey && readable.get(docKey);
	if (page.contentmodel === 'wikitext' && !inline
		|| docKey && !standalone && !withoutWarningSource.has(docKey)
		|| !inline && !standalone) {
		return;
	}
	const inlineWarning = inline && warningTokens(inline.text).length > 0;
	const standaloneWarning = standalone && warningTokens(standalone.text).length > 0;
	if (!inlineWarning && !standaloneWarning || inlineWarning && standaloneWarning) {
		// Missing warnings need a human; multiple locations require editorial judgment.
		return;
	}
	return (inlineWarning ? inline : standalone || inline)!;
}

function resolveWarningSourceUsage(
	pages: ReadonlyMap<string, WarningDependencyPage>,
	wanted: ReadonlyMap<string, Set<string>>,
	{ readable, withoutWarningSource }: Awaited<ReturnType<typeof readWarningSources>>,
	doc: (page: WarningDependencyPage) => string | undefined,
	blocked: WarningReportEntry[],
) {
	const sourceUsage = new Map<string, Set<string>>();
	for (const [key, desired] of wanted) {
		const page = pages.get(key)!;
		const chosen = chooseWarningSource(page, key, { readable, withoutWarningSource }, doc);
		if (!chosen) {
			blocked.push({ page, desired });
			continue;
		}
		const sourceKey = normalizeDependency(chosen.page.title);
		const usage = sourceUsage.get(sourceKey) ?? new Set<string>();
		for (const name of desired) {
			usage.add(name);
		}
		sourceUsage.set(sourceKey, usage);
	}
	return sourceUsage;
}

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
	const { pages, wanted } = await resolveWarningPages(api, references, accounts, skip);

	const doc = (page: WarningDependencyPage) => {
		const title = `${page.title}/doc`;
		if ((page.ns === 10 || page.ns === 828) && !page.title.endsWith('/doc') && !skip(title)) {
			return title;
		}
	};
	const { readable, withoutWarningSource } = await readWarningSources(api, pages, doc, skip);
	const edits: EditPlan[] = [];
	const blocked: WarningReportEntry[] = [];
	const sourceUsage = resolveWarningSourceUsage(pages, wanted, { readable, withoutWarningSource }, doc, blocked);
	for (const [key, desired] of sourceUsage) {
		const source = readable.get(key)!;
		const next = updateWarningText(source.text, desired, owned);
		if (next.blocked) {
			blocked.push({ page: source.page, desired });
		} else if (next.text !== source.text) {
			edits.push({ page: source.page, desired, revid: source.revid, text: next.text });
		}
	}
	return { edits, blocked };
}
