import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import paginate from '#lib/api/paginate.ts';
import { REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';
import type { TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

export const navboxNames = new Set([
	'Template:Navbox',
	'Template:Navbox_with_columns',
	'Template:Navbox_with_collapsible_groups',
]);
export const navboxLuaSelector = [
	'magic-word#invoke[module="Module:Navbox"][function=navbox]',
	'magic-word#invoke[module="Module:Navbox"][function=groups]',
	'magic-word#invoke[module="Module:Navbox_with_columns"][function=navbox]',
].join(', ');

export type NavboxNameParameter = readonly string[];

function isParameterName(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value === value.trim() && !/[{}<>|\r\n]/.test(value);
}

export function isNavboxNameParameter(value: unknown): value is NavboxNameParameter {
	return Array.isArray(value) && value.length > 0
		&& value.every(isParameterName) && new Set(value).size === value.length;
}

/** Recover the full verified chain for an entry that recorded only its first key. */
export function extendsSingleParameter(indexed: NavboxNameParameter, live: NavboxNameParameter): boolean {
	return indexed.length === 1 && live.length > 1 && indexed[0] === live[0];
}

export function sameNameParameter(a: NavboxNameParameter, b: NavboxNameParameter): boolean {
	return a.length === b.length && a.every((name, i) => name === b[i]);
}

const meaningfulChildren = (token?: WikiToken['childNodes'][number]) => token?.childNodes.filter((node) => {
	// In transclusion mode the parser keeps hidden noinclude blocks as
	// opaque tokens, including when they sit inside a triple-brace key.
	return node.type !== 'comment'
		&& !(node.type === 'include' && 'name' in node && node.name === 'noinclude')
		&& node.toString().trim();
}) ?? [];

export type NavboxWrapperEvidence =
	| { kind: 'wrapper'; parameter: NavboxNameParameter }
	| { kind: 'not-wrapper' }
	| { kind: 'unknown' };

/** Read the unambiguous chain of literal keys forwarded to the Navbox name field. */
function forwardedNameParameters(token: TranscludeToken): NavboxNameParameter | undefined {
	const args = token.getArgs('name');
	if (args.size !== 1) {
		return;
	}
	let nodes = meaningfulChildren([...args][0].lastChild);
	const names = new Set<string>();
	while (nodes.length === 1 && nodes[0].type === 'arg') {
		const argument = nodes[0];
		const key = argument.firstChild;
		const parameter = key?.text().trim();
		if (!isParameterName(parameter) || meaningfulChildren(key).some((child) => child.type !== 'text')
			|| names.has(parameter)) {
			return;
		}
		names.add(parameter);
		const fallback = argument.childNodes.find((child) => child.type === 'arg-default');
		nodes = meaningfulChildren(fallback);
	}
	// A terminal fallback is never rewritten. Do not treat a composite
	// expression with an embedded triple-brace argument as another alias.
	return names.size ? [...names] : undefined;
}

/** Validate the source actually transcluded by callers, excluding documentation and comments. */
export function inspectNavboxWrapper(
	source: string,
	resolveTemplate: (title: string) => string = (title) => title,
): NavboxWrapperEvidence {
	useQiuwenParser();
	const ast = Parser.parse(source, true);
	const calls = ast.querySelectorAll<TranscludeToken>('template, magic-word#invoke');
	const navboxes = [
		...calls.filter((token) => token.type === 'template' && navboxNames.has(resolveTemplate(token.name))),
		...ast.querySelectorAll<TranscludeToken>(navboxLuaSelector),
	];
	// No calls can be proven non-wrappers only if there is also no dynamic
	// argument or parser function that could itself emit a navigation box.
	if (!calls.length && !ast.querySelector('arg, magic-word') && !ast.text().includes('{{')) {
		return { kind: 'not-wrapper' };
	}
	if (navboxes.length !== 1 || navboxes[0].parentNode?.type !== 'root') {
		return { kind: 'unknown' };
	}
	const parameter = forwardedNameParameters(navboxes[0]);
	return parameter ? { kind: 'wrapper', parameter } : { kind: 'unknown' };
}

export const BATCH_SIZE = 50;
export const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

interface WikiRevision {
	revid: number;
	slots?: { main?: { content?: string; contentmodel?: string } };
}
export interface WikiPage {
	title: string;
	pageid?: number;
	ns: number;
	missing?: boolean;
	invalid?: boolean;
	revisions?: WikiRevision[];
	redirects?: Array<{ title: string; fragment?: string }>;
}
interface TitleLink {
	from: string;
	to: string;
	tofragment?: string;
}
export interface Query {
	pages?: WikiPage[];
	normalized?: TitleLink[];
	converted?: TitleLink[];
	redirects?: TitleLink[];
	search?: Array<{ title: string }>;
}

export function* batches<T>(list: T[], batchSize = BATCH_SIZE) {
	for (let i = 0; i < list.length; i += batchSize) {
		yield list.slice(i, i + batchSize);
	}
}

export const titleText = (title: string) => title.trim().replaceAll('_', ' ').normalize('NFC');
export const isTemplateTitle = (title: string) => /^Template:[^|#[\]{}<>\r\n]+$/.test(title) && title.slice(9).trim().length > 0;
export function checkedQuery(data: { query?: Query; warnings?: unknown }): Query {
	if (data.warnings || !data.query) {
		throw new Error('求闻查询未完整返回，停止处理 Navbox 模板');
	}
	return data.query;
}

async function readTitleBatch(api: MediaWikiApi, batch: string[], revision?: 'content' | 'ids') {
	const params: MwApiParams = {
		titles: batch,
		converttitles: true,
		redirects: true,
		prop: revision ? 'revisions' : 'info',
		formatversion: 2,
		...revision && { rvprop: revision === 'content' ? 'ids|content' : 'ids', rvslots: 'main' },
	};
	const links = new Map<string, string | undefined>();
	const pages = new Map<string, WikiPage>();
	for await (const data of paginate<{ query?: Query }>(api, params)) {
		const query = checkedQuery(data);
		if (!Array.isArray(query.pages) || revision !== 'content' && data.continue) {
			throw new Error('读取模板时返回不完整的页面列表');
		}
		for (const { from, to, tofragment } of [...query.normalized ?? [], ...query.converted ?? [], ...query.redirects ?? []]) {
			links.set(titleText(from), tofragment ? undefined : titleText(to));
		}
		for (const page of query.pages) {
			const key = titleText(page.title);
			// A metadata-only portion must not overwrite a revision already read.
			if (page.revisions?.length || !pages.has(key)) {
				pages.set(key, page);
			}
		}
	}
	return { links, pages };
}

function resolveTitleKey(title: string, links: ReadonlyMap<string, string | undefined>): string | undefined {
	const visited = new Set<string>();
	let key: string | undefined = title;
	while (key && links.has(key) && !visited.has(key)) {
		visited.add(key);
		key = links.get(key);
	}
	return key && !visited.has(key) ? key : undefined;
}

/** Resolves only redirects without a section target, optionally accepting site-confirmed variants. */
export async function resolveTitles(
	api: MediaWikiApi,
	titles: string[],
	revision: 'content' | 'ids' | undefined = undefined,
): Promise<Map<string, WikiPage>> {
	const result = new Map<string, WikiPage>();
	const uniqueTitles = sorted(titles);
	const batchSize = revision === 'content' ? REVISION_CONTENT_BATCH_SIZE : BATCH_SIZE;
	for (const batch of batches(uniqueTitles, batchSize)) {
		const { links, pages } = await readTitleBatch(api, batch, revision);
		for (const title of batch) {
			const key = resolveTitleKey(title, links);
			const page = key ? pages.get(key) : undefined;
			if (page && page.ns === 10 && page.pageid && !page.missing && !page.invalid) {
				result.set(title, page);
			}
		}
	}
	return result;
}

function appendUnseenRedirects(pages: WikiPage[], visited: Set<string>, next: string[]): void {
	for (const { redirects } of pages) {
		for (const alias of redirects ?? []) {
			const title = titleText(alias.title);
			if (!alias.fragment && isTemplateTitle(title) && !visited.has(title)) {
				visited.add(title);
				next.push(title);
			}
		}
	}
}

async function readRedirectLayer(api: MediaWikiApi, root: string, frontier: string[], visited: Set<string>): Promise<string[]> {
	const next: string[] = [];
	for (const batch of batches(frontier)) {
		for await (const data of paginate<{ query?: Query }>(api, {
			titles: batch,
			prop: 'redirects',
			rdnamespace: 10,
			rdprop: 'title|fragment',
			rdlimit: 'max',
			formatversion: 2,
		})) {
			const { pages } = checkedQuery(data);
			if (!Array.isArray(pages) || pages.some((page) => page.missing || page.invalid)) {
				throw new Error(`无法完整读取 ${root} 的重定向`);
			}
			appendUnseenRedirects(pages, visited, next);
		}
	}
	return next;
}

export async function readRedirects(api: MediaWikiApi, titles: string[]): Promise<Map<string, Set<string>>> {
	const aliases = new Map(titles.map((title) => [title, new Set<string>()]));
	// Query immediate redirects in successive layers, so a redirect to an alias
	// is not lost. Deduplicate before expanding the next layer.
	for (const [root, found] of aliases) {
		let frontier = [root];
		const visited = new Set(frontier);
		while (frontier.length) {
			const next = await readRedirectLayer(api, root, frontier, visited);
			for (const title of next) {
				found.add(title);
			}
			frontier = next;
		}
	}
	return aliases;
}
