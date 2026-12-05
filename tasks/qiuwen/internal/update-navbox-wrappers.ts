import { isDeepStrictEqual } from 'node:util';
import { load } from 'cheerio';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import { READ_MAX_ATTEMPTS, SEARCH_VALIDATION_KEY, isRetryableSearchError } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess, safePostWithToken } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { withBotSummary } from '#qiuwen/lib/bot.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

const navboxNames = new Set([
	'Template:Navbox',
	'Template:Navbox_with_columns',
	'Template:Navbox_with_collapsible_groups',
]);
const navboxLuaSelector = [
	'magic-word#invoke[module="Module:Navbox"][function=navbox]',
	'magic-word#invoke[module="Module:Navbox"][function=groups]',
	'magic-word#invoke[module="Module:Navbox_with_columns"][function=navbox]',
].join(', ');

type Evidence =
	| { kind: 'wrapper'; parameter: string }
	| { kind: 'not-wrapper' }
	| { kind: 'unknown' };

/** Validate the source actually transcluded by callers, excluding documentation and comments. */
export function inspectNavboxWrapper(
	source: string,
	resolveTemplate: (title: string) => string = (title) => title,
): Evidence {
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
	const args = navboxes[0].getArgs('name');
	if (args.size !== 1) {
		return { kind: 'unknown' };
	}
	const value = [...args][0].lastChild;
	const meaningful = value?.childNodes.filter((node) => node.type !== 'comment' && node.toString().trim());
	const argument = meaningful?.[0];
	const parameter = argument?.firstChild?.text();
	if (meaningful?.length !== 1 || argument?.type !== 'arg'
		|| typeof parameter !== 'string' || !parameter.trim() || /[{}<>|\r\n]/.test(parameter)) {
		return { kind: 'unknown' };
	}
	return { kind: 'wrapper', parameter: parameter.trim() };
}

/** Search hits add entries; only independent proof about an existing title can remove one. */
export function planWrapperRegistry(
	current: Readonly<Record<string, string>>,
	verifiedExisting: ReadonlyMap<string, Evidence>,
	searchCandidates: ReadonlyMap<string, Evidence>,
) {
	const next = new Map(Object.entries(current));
	const removed: string[] = [];
	const added: string[] = [];
	const review: string[] = [];
	for (const [title, parameter] of next) {
		const result = verifiedExisting.get(title);
		if (result?.kind === 'not-wrapper') {
			next.delete(title);
			removed.push(title);
		} else if (result?.kind !== 'wrapper' || result.parameter !== parameter) {
			review.push(title);
		}
	}
	for (const [title, result] of searchCandidates) {
		if (result.kind === 'wrapper' && !Object.hasOwn(current, title)) {
			next.set(title, result.parameter);
			added.push(title);
		}
	}
	return { next: Object.fromEntries([...next].sort(([a], [b]) => a < b ? -1 : Number(a > b))), added, removed, review };
}

const CONFIG_TITLE = 'User:星海/Bot/navboxWrappers.json';
const OUTPUT_PATH = 'data/qiuwen/navboxWrappers.json';
const REPOSITORY = { owner: 'lovelyCARDINAL', repo: 'WikiBots' };
const NAME_SEARCH = 'insource:/name *= *[{][{][{]/';
const SEARCH_FILTERS = [
	...[...navboxNames].map((title) => `hastemplate:"${title.slice(9).replaceAll('_', ' ')}"`),
	// A direct Lua call need not transclude any of the three public templates.
	'insource:"invoke" insource:/[Ii][Nn][Vv][Oo][Kk][Ee] *: *[Nn]avbox/',
];
const VARIANTS = ['zh-hans', 'zh-hant', 'zh-cn', 'zh-tw', 'zh-hk', 'zh-mo', 'zh-sg', 'zh-my'];
const BATCH_SIZE = 50;
const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

interface WikiRevision {
	revid: number;
	slots?: { main?: { content?: string; contentmodel?: string } };
}
interface WikiPage {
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
interface Query {
	pages?: WikiPage[];
	normalized?: TitleLink[];
	converted?: TitleLink[];
	redirects?: TitleLink[];
	search?: Array<{ title: string }>;
}

function* batches<T>(list: T[]) {
	for (let i = 0; i < list.length; i += BATCH_SIZE) {
		yield list.slice(i, i + BATCH_SIZE);
	}
}

const titleText = (title: string) => title.trim().replaceAll('_', ' ').normalize('NFC');
const isTemplateTitle = (title: string) => /^Template:[^|#[\]{}<>\r\n]+$/.test(title) && title.slice(9).trim().length > 0;
const isExample = (title: string) => /(?:^|\/)(?:doc|documentation|sandbox|testcases|沙盒|文档|文檔)(?:$|\/)/i.test(title);

function checkedQuery(data: { query?: Query; warnings?: unknown }): Query {
	if (data.warnings || !data.query) {
		throw new Error('求闻查询未完整返回，停止更新 Navbox 包装名单');
	}
	return data.query;
}

async function readConfig(api: MediaWikiApi) {
	const { data } = await api.post<{ query?: Query }>({
		titles: CONFIG_TITLE,
		redirects: true,
		prop: 'revisions',
		rvprop: 'ids|content|contentmodel',
		rvslots: 'main',
		formatversion: 2,
	});
	const query = checkedQuery(data);
	const [page] = query.pages ?? [];
	const links = new Map([...query.normalized ?? [], ...query.redirects ?? []]
		.map(({ from, to, tofragment }) => [from, tofragment ? undefined : to]));
	const visited = new Set<string>();
	let target: string | undefined = CONFIG_TITLE;
	while (target && links.has(target) && !visited.has(target)) {
		visited.add(target);
		target = links.get(target);
	}
	const rev = page?.revisions?.[0];
	const slot = rev?.slots?.main;
	if (data.continue || query.pages?.length !== 1 || !page?.pageid || page.title !== target || visited.has(page.title)
		|| page.missing || page.invalid || !rev?.revid
		|| slot?.contentmodel !== 'json' || typeof slot.content !== 'string') {
		throw new Error(`请先确认 ${CONFIG_TITLE} 指向存在的 JSON 整页；首次使用可人工创建 {}`);
	}
	const value: unknown = JSON.parse(slot.content);
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('包装模板配置须为「模板全名 → 参数名」的 JSON 对象');
	}
	const registry = new Map<string, string>();
	for (const [title, parameter] of Object.entries(value)) {
		const normalized = titleText(title);
		if (!isTemplateTitle(normalized) || typeof parameter !== 'string' || !parameter.trim() || registry.has(normalized)) {
			throw new Error(`无效或重复的包装模板配置：${title}`);
		}
		registry.set(normalized, parameter); // Preserve manually curated mappings.
	}
	return { registry: Object.fromEntries(registry), pageid: page.pageid, revid: rev.revid };
}

async function findCandidates(api: MediaWikiApi): Promise<string[]> {
	const hits: string[] = [];
	for (const filter of SEARCH_FILTERS) {
		for await (const data of paginate<{ query?: Query }>(api, {
			list: 'search',
			errorformat: 'raw',
			srnamespace: 10,
			srlimit: BATCH_SIZE,
			srprop: '',
			srinfo: '',
			srsearch: `${filter} ${NAME_SEARCH}`,
			formatversion: 2,
		}, {
			retry: READ_MAX_ATTEMPTS,
			timeout: 60_000,
			shouldRetry: isRetryableSearchError,
			customEnv: { [SEARCH_VALIDATION_KEY]: true },
		})) {
			const list = checkedQuery(data).search;
			if (!Array.isArray(list) || list.some(({ title }) => typeof title !== 'string')) {
				throw new Error('求闻搜索未返回完整的候选列表');
			}
			hits.push(...list.map(({ title }) => titleText(title)).filter((title) => isTemplateTitle(title) && !isExample(title)));
		}
	}
	return sorted(hits);
}

/** Resolves only redirects without a section target, optionally accepting site-confirmed variants. */
async function resolveTitles(
	api: MediaWikiApi,
	titles: string[],
	revision: 'content' | 'ids' | undefined = undefined,
): Promise<Map<string, WikiPage>> {
	const result = new Map<string, WikiPage>();
	for (const batch of batches(sorted(titles))) {
		const params: MwApiParams = {
			titles: batch,
			converttitles: true,
			redirects: true,
			prop: revision ? 'revisions' : 'info',
			formatversion: 2,
			...revision && { rvprop: revision === 'content' ? 'ids|content' : 'ids', rvslots: 'main' },
		};
		const { data } = await api.post<{ query?: Query }>(params);
		const query = checkedQuery(data);
		if (!Array.isArray(query.pages) || data.continue) {
			throw new Error('读取模板时返回不完整的页面列表');
		}
		const links = new Map([...query.normalized ?? [], ...query.converted ?? [], ...query.redirects ?? []]
			.map(({ from, to, tofragment }) => [titleText(from), tofragment ? undefined : titleText(to)]));
		const pages = new Map(query.pages.map((page) => [titleText(page.title), page]));
		for (const title of batch) {
			const visited = new Set<string>();
			let key: string | undefined = title;
			while (key && links.has(key) && !visited.has(key)) {
				visited.add(key);
				key = links.get(key);
			}
			const page = key && !visited.has(key) ? pages.get(key) : undefined;
			if (page && page.ns === 10 && page.pageid && !page.missing && !page.invalid) {
				result.set(title, page);
			}
		}
	}
	return result;
}

async function readRedirects(api: MediaWikiApi, titles: string[]): Promise<Map<string, Set<string>>> {
	const aliases = new Map(titles.map((title) => [title, new Set<string>()]));
	// Query immediate redirects in successive layers, so a redirect to an alias
	// is not lost. Deduplicate before expanding the next layer.
	for (const [root, found] of aliases) {
		let frontier = [root];
		const visited = new Set(frontier);
		while (frontier.length) {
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
					for (const { redirects } of pages) {
						for (const alias of redirects ?? []) {
							const title = titleText(alias.title);
							if (!alias.fragment && isTemplateTitle(title) && !visited.has(title)) {
								visited.add(title);
								found.add(title);
								next.push(title);
							}
						}
					}
				}
			}
			frontier = next;
		}
	}
	return aliases;
}

function variantMarkup(title: string): string {
	// Leave Chinese text exposed to LanguageConverter, but don't let a
	// template title introduce executable wikitext or HTML.
	return [...title].map((char) => /^[A-Za-z0-9\u0080-\uFFFF ]$/.test(char) ? char : `&#${char.codePointAt(0)};`).join('');
}

async function findVariants(api: MediaWikiApi, titles: string[]) {
	const variants = new Map(titles.map((title) => [title, new Set<string>()]));
	for (const batch of batches(sorted(titles))) {
		const text = batch.map((title, i) => `<span id="navbox-variant-${i}">${variantMarkup(title)}</span>`).join('\n');
		for (const variant of VARIANTS) {
			const { data } = await api.post<{ parse?: { text?: string }; warnings?: unknown }>({
				action: 'parse',
				// Use a Chinese-language page; JSON user pages have an English parse context.
				title: 'Template:Navbox',
				disablelimitreport: true,
				text,
				prop: 'text',
				contentmodel: 'wikitext',
				variant,
				formatversion: 2,
			});
			if (data.warnings || typeof data.parse?.text !== 'string') {
				throw new Error(`求闻未能转换 ${variant} 的模板名称`);
			}
			const html = load(data.parse.text);
			for (const [i, original] of batch.entries()) {
				const element = html(`#navbox-variant-${i}`);
				const title = titleText(element.text());
				if (element.length !== 1 || !isTemplateTitle(title)) {
					throw new Error(`转换结果结构异常：${original}（${variant}）`);
				}
				if (title !== original) {
					variants.get(original)?.add(title);
				}
			}
		}
	}
	return variants;
}

const evidence = (page: WikiPage | undefined, normalize: (title: string) => string): Evidence => {
	const revision = page?.revisions?.[0];
	const content = revision?.slots?.main?.content;
	return revision?.revid && typeof content === 'string' ? inspectNavboxWrapper(content, normalize) : { kind: 'unknown' };
};

export async function updateNavboxWrappers(
	api: MediaWikiApi,
	{ read = getRepoFile, write = putRepoFile } = {},
) {
	// Capture the repository baseline before scanning, never adopt a newer SHA
	// when publishing an older snapshot.
	const previous = await read(OUTPUT_PATH, REPOSITORY).catch((error: unknown) => {
		if (getHttpStatus(error) !== 404) {
			throw error;
		}
		return undefined;
	});
	const config = await readConfig(api);
	const candidates = await findCandidates(api);
	const roots = [...navboxNames].map(titleText);
	const navboxAliases = await readRedirects(api, roots);
	const navboxAliasMap = new Map([...navboxAliases].flatMap(([root, aliases]) => [...aliases].map((alias) => [alias, root])));
	const normalizeNavbox = (title: string) => (navboxAliasMap.get(titleText(title)) ?? titleText(title)).replaceAll(' ', '_');
	const pages = await resolveTitles(api, [...Object.keys(config.registry), ...candidates], 'content');
	const existing = new Map(Object.keys(config.registry).map((title) => [title, evidence(pages.get(title), normalizeNavbox)]));
	const knownPages = new Set(Object.keys(config.registry).map((title) => pages.get(title)?.pageid).filter(Boolean));
	const discovered = new Map<string, Evidence>();
	const discoverySources = new Map<string, string>();
	for (const title of candidates) {
		const page = pages.get(title);
		if (page?.pageid && !knownPages.has(page.pageid) && !roots.includes(page.title) && !isExample(page.title)) {
			discovered.set(page.title, evidence(page, normalizeNavbox));
			discoverySources.set(page.title, title);
		}
	}
	const plan = planWrapperRegistry(config.registry, existing, discovered);
	for (const title of plan.review) {
		console.warn(`保留待复核的配置：${title}`);
	}
	console.info(`Navbox 包装模板：新增 ${plan.added.length}，移除 ${plan.removed.length}`);

	const indexed = new Map<string, { parameter: string; pageid: number }>();
	for (const [title, parameter] of Object.entries(plan.next)) {
		const page = pages.get(title);
		if (!page?.pageid) {
			// A pending manual entry stays on-wiki but cannot become a verified alias.
			continue;
		}
		const other = indexed.get(page.title);
		if (other && other.parameter !== parameter) {
			throw new Error(`同一模板有相互冲突的人工参数映射：${page.title}`);
		}
		indexed.set(page.title, { parameter, pageid: page.pageid });
	}
	const allTitles = sorted(indexed.keys());
	const aliases = await readRedirects(api, allTitles);
	const possible = await findVariants(api, sorted([...allTitles, ...[...aliases.values()].flatMap((list) => [...list])]));
	const verified = await resolveTitles(api, sorted([...possible.values()].flatMap((list) => [...list])));
	const index = Object.fromEntries(allTitles.map((title) => {
		const entry = indexed.get(title)!;
		const redirects = sorted(aliases.get(title) ?? []);
		const variants = sorted([title, ...redirects].flatMap((alias) => [...possible.get(alias) ?? []])
			.filter((candidate) => candidate !== title && !redirects.includes(candidate) && verified.get(candidate)?.pageid === entry.pageid));
		return [title, { parameter: entry.parameter, redirects, variants }];
	}));

	// Revalidate only the sources that would change the registry. Check the
	// lookup title as well as page ID/revision so a retargeted alias is caught.
	const sources = [...plan.removed, ...plan.added.map((title) => discoverySources.get(title)!)];
	const latest = await resolveTitles(api, sources, 'ids');
	for (const title of sources) {
		const before = pages.get(title);
		const after = latest.get(title);
		if (!before?.revisions?.[0]?.revid || after?.title !== before.title || after.pageid !== before.pageid
			|| after.revisions?.[0]?.revid !== before.revisions[0].revid) {
			throw new Error(`模板 ${title} 在扫描期间已变化，未写入名单或索引；请重新运行`);
		}
	}

	const beforeWrite = await readConfig(api);
	if (beforeWrite.pageid !== config.pageid || beforeWrite.revid !== config.revid) {
		throw new Error('站内配置或重定向目标在扫描期间已被修改，请重新运行；未覆盖人工编辑');
	}

	let expectedRevision = config.revid;
	if (!isDeepStrictEqual(config.registry, plan.next)) {
		const response = await safePostWithToken<{ edit?: { newrevid?: number } }>(api, 'csrf', {
			action: 'edit',
			pageid: config.pageid,
			baserevid: config.revid,
			nocreate: true,
			text: JSON.stringify(plan.next, null, '\t'),
			summary: withBotSummary('更新 Navbox 包装模板名单'),
			bot: true,
			watchlist: 'nochange',
		}, { retry: 1 });
		assertEditSuccess(response?.data);
		const newRevision = response?.data.edit?.newrevid;
		if (!newRevision) {
			throw new Error('站内名单写入未返回新修订号，停止发布 GitHub 索引；请重新运行');
		}
		expectedRevision = newRevision;
	}
	const current = await readConfig(api);
	if (current.pageid !== config.pageid || current.revid !== expectedRevision || !isDeepStrictEqual(current.registry, plan.next)) {
		throw new Error('站内配置已变化，停止发布 GitHub 索引，请重新运行');
	}

	const output = `${JSON.stringify({ sourceRevision: current.revid, wrappers: index }, null, '\t') }\n`;
	if (previous?.content !== output) {
		try {
			await write(OUTPUT_PATH, {
				...REPOSITORY,
				...previous && { sha: previous.sha },
				content: output,
				message: 'auto: update Qiuwen Navbox wrapper index',
			});
		} catch (cause) {
			throw new Error(`发布 GitHub 索引失败（站内名单修订 ${current.revid}）；请重新运行同步，不要回滚站内名单`, { cause });
		}
		const published = await readConfig(api);
		if (published.pageid !== config.pageid || published.revid !== expectedRevision) {
			throw new Error('站内配置在发布时发生变化，GitHub 索引可能已落后；请重新运行同步');
		}
		console.info('GitHub Navbox 索引已更新');
	} else {
		console.info('GitHub Navbox 索引无变化');
	}
}

if (import.meta.main) {
	await runTask('qiuwen/internal/updateNavboxWrappers', async () => {
		if (!config.ghaccess) {
			throw new Error('同步 Navbox 索引需要可写入仓库的 GitHub token');
		}
		await updateNavboxWrappers(await createAndLogin('qiuwen', 'bot'));
	});
}
