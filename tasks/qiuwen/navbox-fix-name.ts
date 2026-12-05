import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import { createAndLogin } from '#lib/api/createApi.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { literalFieldValue, readParameterFields, replaceLiteralField } from '#lib/wiki/categoryParameters.ts';
import type { TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';
import { deniesBotEdit, withBotSummary } from '#qiuwen/lib/bot.ts';
import { BATCH_SIZE, extendsSingleParameter, inspectNavboxWrapper, isNavboxNameParameter, navboxLuaSelector, navboxNames, readRedirects, resolveTitles, sameNameParameter, type NavboxNameParameter } from '#qiuwen/lib/navbox.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';
import index from '../../data/qiuwen/navboxWrappers.json' with { type: 'json' };

const EDIT_CONCURRENCY = 5;
const example = /(?:^Template:|\/)(?:sandbox|doc|documentation|testcases?|沙盒|[測测][試试](?:[用样樣]例)?|[說说]明|文[档檔])(?:\/|$)/i;
const templateKey = (title: string) => Parser.normalizeTitle(title).title;
const displayTitle = (title: string) => title.replaceAll('_', ' ');

interface WrapperRevision {
	lookup: string;
	title: string;
	pageid: number;
	revid: number;
}

interface NavboxCall {
	canonical: string;
	parameter: NavboxNameParameter;
	wrapper?: WrapperRevision;
}

interface Candidate {
	pageid: number;
	ns: number;
	title: string;
	missing?: boolean;
	redirect?: boolean;
	revisions?: Array<{ revid: number; slots?: { main?: { content?: string; contentmodel?: string } } }>;
}

/** Only rewrite a single unambiguous, active Navbox call with an explicit literal name. */
export function planNavboxName(content: string, title: string, calls: ReadonlyMap<string, NavboxCall>,
	optedOut: (ast: WikiToken) => boolean = deniesBotEdit) {
	useQiuwenParser();
	if (!title.startsWith('Template:') || example.test(title)) {
		return;
	}
	const name = title.slice('Template:'.length);
	if (!name || /[{}<>|[\]&#\r\n]/.test(name) || name.includes("''")) {
		return;
	}
	const ast = Parser.parse(content, true);
	if (ast.toString() !== content) {
		return;
	}
	const topLevel = (token: TranscludeToken) => token.parentNode?.type === 'root'
		|| token.parentNode?.type === 'onlyinclude' && token.parentNode.parentNode?.type === 'root';
	const navboxes = [
		...ast.querySelectorAll<TranscludeToken>('template').flatMap((token) => {
			const call = calls.get(token.name);
			return call && topLevel(token) ? [{ token, ...call }] : [];
		}),
		...ast.querySelectorAll<TranscludeToken>(navboxLuaSelector).filter(topLevel)
			.map((token): NavboxCall & { token: TranscludeToken } => ({ token, canonical: '', parameter: ['name'] })),
	];
	if (navboxes.length !== 1) {
		return;
	}
	const { token, canonical, parameter, wrapper } = navboxes[0];
	// Native Navbox accepts the child mode in position 1 or as border.
	// A wrapper can use position 1 for something else (e.g. its title).
	const border = (!canonical || navboxNames.has(canonical) ? token.getValue('1')?.trim() : undefined)
		|| token.getValue('border')?.trim();
	if (canonical === templateKey(title) || border === 'child' || border === 'subgroup') {
		return;
	}
	// Triple-brace defaults are selected only when the preferred key is
	// absent. A present empty or dynamic argument still shadows later keys.
	const selected = parameter.map((key) => ({ key, args: [...token.getArgs(key)] }))
		.find(({ args }) => args.length);
	if (!selected || selected.args.length !== 1 || selected.args[0].anon && !/^[1-9]\d*$/.test(selected.key)) {
		return;
	}
	const [arg] = selected.args;
	const [field] = readParameterFields(arg);
	const original = literalFieldValue(field);
	const oldName = original?.trim();
	if (original === undefined || !oldName) {
		return;
	}
	const oldTitle = Parser.normalizeTitle(`Template:${oldName}`);
	if (!oldTitle.valid || oldTitle.fragment !== undefined || oldTitle.title === templateKey(title) || optedOut(Parser.parse(content))) {
		return;
	}
	arg.setValue(replaceLiteralField(field, original, name, arg.anon));
	const text = ast.toString();
	return text === content ? undefined : { text, oldName, name, ...wrapper && { wrapper } };
}

async function loadCalls(api: MediaWikiApi): Promise<Map<string, NavboxCall>> {
	const wrappers = Object.entries(index.wrappers);
	for (const [title, { parameter }] of wrappers) {
		if (!isNavboxNameParameter(parameter)) {
			throw new Error(`Navbox 索引模板 ${title} 的参数必须为非空有序数组`);
		}
	}
	const roots = [...navboxNames].map(displayTitle);
	const baseAliases = await readRedirects(api, roots);
	const indexedTitles = wrappers.flatMap(([title, { redirects, variants }]) => [title, ...redirects, ...variants]);
	const resolved = await resolveTitles(api, indexedTitles, 'content');
	const calls = new Map<string, NavboxCall>();
	for (const [root, aliases] of baseAliases) {
		for (const name of [root, ...aliases]) {
			calls.set(templateKey(name), { canonical: templateKey(root), parameter: ['name'] });
		}
	}
	const resolveBase = (title: string) => {
		const canonical = calls.get(title)?.canonical;
		return canonical && navboxNames.has(canonical) ? canonical : title;
	};
	for (const [title, { parameter, redirects, variants }] of wrappers) {
		const page = resolved.get(title);
		// Don't trust an old alias that now points somewhere else, or a
		// canonical index entry that has since become a redirect.
		if (!page?.pageid || page.title !== title) {
			console.warn(`跳过已变更或不存在的 Navbox 包装模板：${title}`);
			continue;
		}
		const revision = page.revisions?.[0];
		const revid = revision?.revid;
		const content = revision?.slots?.main?.content;
		const live = typeof content === 'string' ? inspectNavboxWrapper(content, resolveBase) : undefined;
		if (!revid || live?.kind !== 'wrapper' || !sameNameParameter(parameter, live.parameter) && !extendsSingleParameter(parameter, live.parameter)) {
			console.warn(`跳过 Navbox 包装模板 ${title}：索引参数 ${parameter}，当前${live?.kind === 'wrapper' ? `参数为 ${live.parameter}` : '无法确认转发参数'}`);
			continue;
		}
		for (const alias of [title, ...redirects, ...variants]) {
			if (resolved.get(alias)?.pageid !== page.pageid) {
				console.warn(`跳过已失效的 Navbox 包装模板别名：${alias}（原目标 ${title}）`);
			} else if (!calls.has(templateKey(alias))) {
				calls.set(templateKey(alias), {
					canonical: templateKey(title),
					parameter: live.parameter,
					wrapper: { lookup: alias, title, pageid: page.pageid, revid },
				});
			}
		}
	}
	return calls;
}

export async function fixNavboxNames(api: MediaWikiApi): Promise<void> {
	useQiuwenParser();
	const calls = await loadCalls(api);
	const sources = [...calls.keys(), 'Module:Navbox', 'Module:Navbox_with_columns'];
	const seen = new Set<number>();
	let changed = 0;
	for (const titles of splitAndJoin(sources, BATCH_SIZE)) {
		for await (const data of paginate<{ query?: { pages?: Candidate[] } }>(api, {
			action: 'query',
			generator: 'transcludedin',
			titles,
			gtinamespace: 10,
			gtishow: '!redirect',
			gtilimit: BATCH_SIZE,
			prop: 'revisions',
			rvprop: 'ids|contentmodel|content',
			rvslots: 'main',
			formatversion: 2,
		})) {
			const pages = data.query?.pages;
			// Format version 2 uses a boolean despite wiki-saikou's version 1 type.
			// An empty batch legitimately omits query and pages.
			if (!data.warnings && data.query === undefined && (data.batchcomplete as unknown) === true && !data.continue) {
				continue;
			}
			if (data.warnings || !Array.isArray(pages)) {
				throw new Error('求闻未返回完整的 Navbox 模板候选页');
			}
			const pending = pages.flatMap(({ pageid, title, ns, missing, redirect, revisions }) => {
				if (ns !== 10 || missing || redirect || !Number.isSafeInteger(pageid) || pageid <= 0 || seen.has(pageid)) {
					return [];
				}
				const revision = revisions?.[0];
				const main = revision?.slots?.main;
				if (!revision?.revid || main?.contentmodel !== 'wikitext' || typeof main.content !== 'string') {
					return [];
				}
				seen.add(pageid);
				const edit = planNavboxName(main.content, title, calls);
				if (!edit) {
					return [];
				}
				return [{ title, revid: revision.revid, edit }];
			});
			const stale = new Set<string>();
			// Check only the edits that can start now, not those queued behind earlier writes.
			for (let offset = 0; offset < pending.length; offset += EDIT_CONCURRENCY) {
				const window = pending.slice(offset, offset + EDIT_CONCURRENCY);
				const wrappers = new Map(window.flatMap(({ edit: { wrapper } }) => wrapper && !stale.has(wrapper.lookup)
					? [[wrapper.lookup, wrapper] as const]
					: []));
				// Resolve the exact spelling used by callers, so a moved wrapper or
				// a retargeted alias cannot silently reuse an old parameter order.
				const current = await resolveTitles(api, [...wrappers.keys()], 'ids');
				for (const [lookup, before] of wrappers) {
					const after = current.get(lookup);
					if (after?.title !== before.title || after.pageid !== before.pageid || after.revisions?.[0]?.revid !== before.revid) {
						console.warn(`跳过使用 ${lookup} 的编辑：Navbox 包装模板在扫描期间已变化`);
						stale.add(lookup);
					}
				}
				const safe = window.filter(({ edit }) => !edit.wrapper || !stale.has(edit.wrapper.lookup));
				const results = await mapLimit(safe, EDIT_CONCURRENCY, async ({ title, revid, edit }) => {
					const result = await safePostWithToken(api, 'csrf', {
						action: 'edit',
						title,
						text: edit.text,
						baserevid: revid,
						nocreate: true,
						bot: true,
						minor: true,
						watchlist: 'nochange',
						summary: withBotSummary(`修复 Navbox 模板名称：${edit.oldName} → ${edit.name}`),
					}, { skipEditConflict: true, skipProtectedPage: true });
					return Boolean(result);
				});
				changed += results.filter(Boolean).length;
			}
		}
	}
	console.info(`已检查 ${seen.size} 个模板，已修复 ${changed} 个`);
}

if (import.meta.main) {
	await runTask('qiuwen/navbox-fix-name', async () => {
		await fixNavboxNames(await createAndLogin('qiuwen', 'bot'));
	});
}
