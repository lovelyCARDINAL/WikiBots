import { isDeepStrictEqual } from 'node:util';
import { load } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import { READ_MAX_ATTEMPTS, SEARCH_VALIDATION_KEY, isRetryableSearchError } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { assertEditSuccess, warnPageProtection } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { recordWriteFailure, markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import { withBotSummary } from '#qiuwen/lib/bot.ts';
import { BATCH_SIZE, batches, checkedQuery, extendsSingleParameter, isNavboxNameParameter, isTemplateTitle, inspectNavboxWrapper, navboxNames, readRedirects, resolveTitles, sameNameParameter, sorted, titleText, type NavboxNameParameter, type NavboxWrapperEvidence, type Query, type WikiPage } from '#qiuwen/lib/navbox.ts';

/** Search hits add entries; only independent proof about an existing title can remove one. */
export function planWrapperRegistry(
	current: Readonly<Record<string, NavboxNameParameter>>,
	verifiedExisting: ReadonlyMap<string, NavboxWrapperEvidence>,
	searchCandidates: ReadonlyMap<string, NavboxWrapperEvidence>,
) {
	const next = new Map(Object.entries(current));
	const removed: string[] = [];
	const added: string[] = [];
	const expanded: string[] = [];
	const review: string[] = [];
	for (const [title, parameter] of next) {
		const result = verifiedExisting.get(title);
		if (result?.kind === 'not-wrapper') {
			next.delete(title);
			removed.push(title);
		} else if (result?.kind === 'wrapper' && extendsSingleParameter(parameter, result.parameter)) {
			next.set(title, result.parameter);
			expanded.push(title);
		} else if (result?.kind !== 'wrapper' || !sameNameParameter(result.parameter, parameter)) {
			review.push(title);
		}
	}
	for (const [title, result] of searchCandidates) {
		if (result.kind === 'wrapper' && !Object.hasOwn(current, title)) {
			next.set(title, result.parameter);
			added.push(title);
		}
	}
	return { next: Object.fromEntries([...next].sort(([a], [b]) => a < b ? -1 : Number(a > b))), added, removed, review, expanded };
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
const isExample = (title: string) => /(?:^|\/)(?:doc|documentation|sandbox|testcases|沙盒|文档|文檔)(?:$|\/)/i.test(title);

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
	const invalidConfig = () => new Error(`请先确认 ${CONFIG_TITLE} 指向存在的 JSON 整页；首次使用可人工创建 {}`);
	// Resolve the exact page first; a valid JSON revision cannot prove the identity of a retargeted alias.
	if (data.continue || query.pages?.length !== 1) {
		throw invalidConfig();
	}
	const validTarget = page && page.title === target && !visited.has(page.title);
	if (!page?.pageid || !validTarget || page.missing || page.invalid) {
		throw invalidConfig();
	}
	if (!rev?.revid || slot?.contentmodel !== 'json' || typeof slot.content !== 'string') {
		throw invalidConfig();
	}
	const value: unknown = JSON.parse(slot.content);
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('包装模板配置须为「模板全名 → 有序参数数组」的 JSON 对象');
	}
	const registry = new Map<string, NavboxNameParameter>();
	for (const [title, parameter] of Object.entries(value)) {
		const normalized = titleText(title);
		if (!isTemplateTitle(normalized) || !isNavboxNameParameter(parameter) || registry.has(normalized)) {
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

function variantMarkup(title: string): string {
	// Leave Chinese text exposed to LanguageConverter, but don't let a
	// template title introduce executable wikitext or HTML.
	return [...title].map((char) => /^[A-Za-z0-9\u0080-\uFFFF ]$/.test(char) ? char : `&#${char.codePointAt(0)};`).join('');
}

async function collectVariantBatch(api: MediaWikiApi, batch: string[], text: string, variant: string, variants: Map<string, Set<string>>): Promise<void> {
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

async function findVariants(api: MediaWikiApi, titles: string[]) {
	const variants = new Map(titles.map((title) => [title, new Set<string>()]));
	for (const batch of batches(sorted(titles))) {
		const text = batch.map((title, i) => `<span id="navbox-variant-${i}">${variantMarkup(title)}</span>`).join('\n');
		for (const variant of VARIANTS) {
			await collectVariantBatch(api, batch, text, variant, variants);
		}
	}
	return variants;
}

const evidence = (page: WikiPage | undefined, normalize: (title: string) => string): NavboxWrapperEvidence => {
	const revision = page?.revisions?.[0];
	const content = revision?.slots?.main?.content;
	return revision?.revid && typeof content === 'string' ? inspectNavboxWrapper(content, normalize) : { kind: 'unknown' };
};

async function buildWrapperIndex(api: MediaWikiApi, nextRegistry: Record<string, readonly string[]>, pages: ReadonlyMap<string, WikiPage>) {
	const indexed = new Map<string, { parameter: readonly string[]; pageid: number }>();
	for (const [title, parameter] of Object.entries(nextRegistry)) {
		const page = pages.get(title);
		if (!page?.pageid) {
			// A pending manual entry stays on-wiki but cannot become a verified alias.
			continue;
		}
		const other = indexed.get(page.title);
		if (other && !sameNameParameter(other.parameter, parameter)) {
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

	return index;
}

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
	const discovered = new Map<string, NavboxWrapperEvidence>();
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
	console.info(`Navbox 包装模板：新增 ${plan.added.length}，移除 ${plan.removed.length}，扩充参数 ${plan.expanded.length}`);

	const nextRegistry = plan.next;
	const index = await buildWrapperIndex(api, nextRegistry, pages);

	// Revalidate only the sources that would change the registry. Check the
	// lookup title as well as page ID/revision so a retargeted alias is caught.
	const sources = [...plan.removed, ...plan.expanded, ...plan.added.map((title) => discoverySources.get(title)!)];
	const verifySources = async (phase: string) => {
		const latest = await resolveTitles(api, sources, 'ids');
		for (const title of sources) {
			const before = pages.get(title);
			const after = latest.get(title);
			if (!before?.revisions?.[0]?.revid || after?.title !== before.title || after.pageid !== before.pageid
				|| after.revisions?.[0]?.revid !== before.revisions[0].revid) {
				throw new Error(`模板 ${title} 在扫描期间已变化，${phase}已停止；请重新运行`);
			}
		}
	};

	const beforeWrite = await readConfig(api);
	if (beforeWrite.pageid !== config.pageid || beforeWrite.revid !== config.revid) {
		throw new Error('站内配置或重定向目标在扫描期间已被修改，请重新运行；未覆盖人工编辑');
	}

	let expectedRevision = config.revid;
	if (!isDeepStrictEqual(config.registry, nextRegistry)) {
		await verifySources('写入站内名单');
		let newRevision: number | undefined;
		try {
			const { data } = await api.postWithToken<{ edit?: { newrevid?: number } }>('csrf', {
				action: 'edit',
				pageid: config.pageid,
				baserevid: config.revid,
				nocreate: true,
				text: JSON.stringify(nextRegistry, null, '\t'),
				summary: withBotSummary('更新 Navbox 包装模板名单'),
				bot: true,
				watchlist: 'nochange',
			}, { retry: 1 });
			assertEditSuccess(data);
			newRevision = data.edit?.newrevid;
		} catch (error) {
			if (warnPageProtection(error, `${CONFIG_TITLE} (pageid=${config.pageid})`)) {
				markTaskIncomplete('发布 GitHub Navbox 索引', '站内配置页受保护，未写入名单。');
				return;
			}
			recordWriteFailure(CONFIG_TITLE, error instanceof Error ? error.message : String(error));
			throw error;
		}
		if (!newRevision) {
			throw new Error('站内名单写入未返回新修订号，停止发布 GitHub 索引；请重新运行');
		}
		expectedRevision = newRevision;
	}
	const current = await readConfig(api);
	if (current.pageid !== config.pageid || current.revid !== expectedRevision || !isDeepStrictEqual(current.registry, nextRegistry)) {
		throw new Error('站内配置已变化，停止发布 GitHub 索引，请重新运行');
	}

	const output = `${JSON.stringify({ sourceRevision: current.revid, wrappers: index }, null, '\t') }\n`;
	if (previous?.content !== output) {
		await verifySources('发布 GitHub 索引');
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
