import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { createAndLogin, createApi } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import { warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import { assertEditSuccess, warnPageProtection } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import { recordWriteFailure, markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';
import { createInterfaceCommitReader, formatInterfaceConfigurationSummary, formatInterfaceEditSummary } from '#moegirl/lib/interface-commit.ts';
import { INTERFACE_DEPLOY_ATTEMPTS, InterfaceSiteUnavailableError, interfaceSiteRequest, runInterfaceSites, type SkippedInterfaceSite } from '#moegirl/lib/interface-deploy-site.ts';
import {
	canonicalInterfaceTitle, collectInterfacePages, type CurrentInterfacePage, findInterfaceSource, findInterfaceWidgetSource, formatInterfaceUnusedAt, gadgetsDefinitionTitle, hasInterfaceUnusedMarker, type InterfacePage,
	type InterfaceSite, isInterfaceResourceTitle, isInterfaceWidgetTitle,
	normalizeInterfacePage, type PlannedInterfaceEdit, planInterfaceEdit, planInterfaceUnused, prepareInterfaceWrite, readGhiaDeploymentCommit, readGhiaOriginalLink, readInterfaceProvenance, readRetiredInterfacePaths, retiredInterfaceTitle, selectInterfaceSites,
} from '#moegirl/lib/interface-deploy.ts';
import { definitionChangePaths, definitionResourceTitles, formatGadgetsDefinition, generateGadgetsDefinition, planGadgetsDefinition } from '#moegirl/lib/interface-gadgets-definition.ts';
import { readHistoricalGadgetPublications, verifyHistoricalInterfaceSource, verifyHistoricalWidgetSource } from '#moegirl/lib/interface-retirement.ts';
import { interfaceArtifactSourcePaths } from '#moegirl/lib/interface-source-commit.ts';
import { createInterfaceVendorReader } from '#moegirl/lib/interface-vendor.ts';

interface InterfaceCheck {
	site: InterfaceSite;
	title: string;
	baseRevision: number | null;
}
interface InterfaceRetirement {
	site: InterfaceSite;
	title: string;
	baseRevision: number;
	summary: string;
}
interface InterfaceDeployPlan {
	commit: string;
	skippedSites: SkippedInterfaceSite[];
	retiredEdits: InterfaceRetirement[];
	edits: PlannedInterfaceEdit[];
	checks: InterfaceCheck[];
}

const siteKeys = { zh: 'zh', commons: 'cm' } as const satisfies Record<InterfaceSite, string>;
const siteUrls = { zh: 'https://mzh.moegirl.org.cn', commons: 'https://commons.moegirl.org.cn' } as const;
const selectedSites = selectInterfaceSites(process.env.INTERFACE_SITE ?? '');
const requestedPage = normalizeInterfacePage(process.env.INTERFACE_PAGE ?? '');
const wantsDefinition = requestedPage === gadgetsDefinitionTitle;

function planEdit(page: InterfacePage, current: CurrentInterfacePage | undefined) {
	return page.title === gadgetsDefinitionTitle ? planGadgetsDefinition(page, current) : planInterfaceEdit(page, current);
}

async function readCurrentPages(api: MediaWikiApi, titles: string[]): Promise<Map<string, CurrentInterfacePage>> {
	const result = new Map<string, CurrentInterfacePage>();
	for (let i = 0; i < titles.length; i += 20) {
		const chunk = titles.slice(i, i + 20);
		const { data } = await interfaceSiteRequest(`读取现有页面（第 ${Math.floor(i / 20) + 1} 批，${chunk.length} 页）`, () => api.post<{
			query?: { normalized?: Array<{ from: string; to: string }>; pages?: CurrentInterfacePage[] };
		}>({
			action: 'query',
			prop: 'info|revisions',
			titles: chunk,
			rvprop: 'ids|content|contentmodel',
			rvslots: 'main',
			formatversion: 2,
			maxlag: 5,
		}, { retry: INTERFACE_DEPLOY_ATTEMPTS }));
		const normalized = new Map(data.query?.normalized?.map(({ from, to }) => [from, to]));
		const byTitle = new Map(data.query?.pages?.map((page) => [canonicalInterfaceTitle(page.title), page]));
		for (const title of chunk) {
			const current = byTitle.get(canonicalInterfaceTitle(normalized.get(title) ?? title));
			if (!current) {
				throw new Error(`未读到当前页面 ${title}`);
			}
			result.set(title, current);
		}
	}
	return result;
}

function reportPage(site: InterfaceSite, title: string): string {
	const url = new URL('/index.php', siteUrls[site]);
	url.searchParams.set('title', title.replaceAll(' ', '_'));
	const label = title.replaceAll(/[!-/:-@[-`{-~]/gu, (char) => `&#${char.charCodeAt(0)};`);
	return `${site} · [${label}](<${url.href}>)`;
}

async function summarize(lines: string[]) {
	const message = lines.join('\n');
	console.info(message);
	if (process.env.GITHUB_STEP_SUMMARY) {
		await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n\n`);
	}
	if (process.env.ACTIONS_REPORT) {
		try {
			await appendFile(process.env.ACTIONS_REPORT, `${message}\n\n`);
		} catch {
			console.warn('无法写入备用部署报告，请查看运行汇总。');
		}
	}
}

async function previewDefinition(repo: string, output: string) {
	if (requestedPage && !wantsDefinition) {
		return;
	}
	await mkdir(output, { recursive: true });
	for (const site of selectedSites) {
		const definition = await generateGadgetsDefinition(repo, site);
		await writeFile(path.join(output, `${site}.wikitext`), definition);
		console.info(`${site}：已生成 Gadgets-definition 候选`);
	}
	if (process.env.GITHUB_OUTPUT) {
		await appendFile(process.env.GITHUB_OUTPUT, 'has_definition=true\n');
	}
}

function definitionResourceModel(title: string) {
	const ext = title.slice(title.lastIndexOf('.') + 1);
	return ext === 'js' ? 'javascript' : ext;
}

async function readLiveGadgetReferences(api: MediaWikiApi, site: InterfaceSite): Promise<Set<string>> {
	const current = await readCurrentPages(api, [gadgetsDefinitionTitle]);
	const definition = current.get(gadgetsDefinitionTitle);
	const main = definition?.revisions?.[0]?.slots?.main;
	if (definition?.ns !== 8 || definition.redirect || main?.contentmodel !== 'wikitext' || typeof main.content !== 'string') {
		throw new Error(`${site} 无法读取现有 Gadgets-definition，拒绝打标。`);
	}
	return new Set(definitionResourceTitles(main.content).map(canonicalInterfaceTitle));
}

async function planUnusedPages(repo: string, commit: string, active: InterfacePage[], publications: PlannedInterfaceEdit[], tracked: ReadonlySet<string>, readCommit: Awaited<ReturnType<typeof createInterfaceCommitReader>>, sites: readonly InterfaceSite[], { retired, historic }: Awaited<ReturnType<typeof preparePlanSources>>['retirementSources']) {
	if (wantsDefinition) {
		return [];
	}
	const wanted = canonicalInterfaceTitle(requestedPage);
	const legacyPaths = new Set(retired);
	const edits: InterfaceRetirement[] = [];
	const already: string[] = [];
	const skipped: string[] = [];
	const timestamp = formatInterfaceUnusedAt(new Date());
	for (const site of sites) {
		const activeTitles = new Set(active.filter((page) => page.site === site).map(({ title }) => canonicalInterfaceTitle(title)));
		// A surviving Widget source protects its page even if a build did not output it.
		for (const file of tracked) {
			const title = file.startsWith(`widgets/${site}/`) && retiredInterfaceTitle(file, site);
			if (title) {
				activeTitles.add(canonicalInterfaceTitle(title));
			}
		}
		const historicallyPublished = historic?.get(site) ?? new Set<string>();
		const candidates = new Map<string, string>();
		const add = (title: string) => {
			const key = canonicalInterfaceTitle(title);
			if (!activeTitles.has(key) && (!wanted || key === wanted)) {
				candidates.set(key, title);
			}
		};
		for (const title of historicallyPublished) {
			add(title);
		}
		for (const file of retired) {
			// Widgets, globals and groups have site-specific paths, not gadget definitions.
			if (file.startsWith(`widgets/${site}/`) || file.startsWith(`src/global/${site}/`) || file.startsWith(`src/groups/${site}/`)) {
				const title = retiredInterfaceTitle(file, site);
				if (title) {
					add(title);
				}
			}
		}
		if (!candidates.size) {
			continue;
		}
		const api = createApi(siteKeys[site], INTERFACE_DEPLOY_ATTEMPTS);
		const referenced = [...candidates.values()].some(isInterfaceResourceTitle) ? await readLiveGadgetReferences(api, site) : new Set<string>();
		const plannedDefinition = publications.find((edit) => edit.site === site && edit.title === gadgetsDefinitionTitle);
		const desiredReferences = plannedDefinition
			? new Set(definitionResourceTitles(plannedDefinition.text).map(canonicalInterfaceTitle))
			: referenced;
		const titles = [...candidates].filter(([key]) => !desiredReferences.has(key)).map(([, title]) => title);
		if (wanted && !titles.length) {
			skipped.push(`${site}：页面仍被线上定义或待部署定义引用。`);
		}
		const current = await readCurrentPages(api, titles);
		for (const title of titles) {
			const page = current.get(title);
			const link = page && readGhiaOriginalLink(title, page);
			const ownSitePath = link && new RegExp(`^blob/[^/]+/src/(?:global|groups)/${site}/`).test(link);
			const gadgetLink = link && (/^tree\/[^/]+\/packages\//.test(link)
				|| /^tree\/master\/scripts\/(?:vendor|browserify)$/.test(link)
				|| /^blob\/[^/]+\/(?:src\/gadgets\/|scripts\/(?:vendor|browserify)\/targets\.yaml$)/.test(link));
			const sourceCommit = page && readGhiaDeploymentCommit(title, page);
			const verified = link && (isInterfaceWidgetTitle(title)
				? await verifyHistoricalWidgetSource(repo, commit, site, title, link, sourceCommit)
				: (ownSitePath || gadgetLink && historicallyPublished.has(title))
				&& await verifyHistoricalInterfaceSource(repo, commit, link, title, legacyPaths, sourceCommit));
			if (!page || !verified) {
				if (wanted) {
					skipped.push(`${site}：页面不存在，或其站点和 GHIA 来源无法核实。`);
				}
				continue;
			}
			try {
				const entry = planInterfaceUnused(site, title, page, timestamp);
				if (entry) {
					let summary = `界管库部署：标记未使用（${commit.slice(0, 12)}）`;
					if (isInterfaceWidgetTitle(title)) {
						const removal = await readCommit([`widgets/${site}/${title.slice('Widget:'.length)}`]).catch(() => undefined);
						summary = removal ? formatInterfaceEditSummary(removal, true) : `标记为待删除：界管库部署（${commit.slice(0, 12)}）`;
					}
					edits.push({ site, title, baseRevision: entry.baseRevision, summary });
				} else {
					already.push(`${site} ${title}`);
				}
			} catch {
				skipped.push(`${site} ${title}：现有标记无法校验。`);
			}
		}
	}
	await summarize([
		'### 界面资源退役标记预览',
		`待标 ${edits.length} 页，已有标记 ${already.length} 页。`,
		...edits.map(({ site, title }) => `- 待标：${site} ${title}`),
		...already.map((page) => `- 已标，不重置：${page}`),
		...skipped.map((page) => `- 跳过：${page}`),
		'仅检查有 Git 旧发布记录或源文件移除记录且来源匹配的页面。计时从实际打标开始；外部部署机器人可能到期删页。',
	]);
	return edits;
}

async function createSitePlan(repo: string, commit: string, sites: readonly InterfaceSite[], {
	active, selectedResources, provenance, readCommit, readVendor, retirementSources,
}: Awaited<ReturnType<typeof preparePlanSources>>) {
	const edits: PlannedInterfaceEdit[] = [];
	const checks: InterfaceCheck[] = [];
	const definitionWarnings: string[] = [];
	let scanned = 0;
	for (const site of sites) {
		const selected = selectedResources.filter((page) => page.site === site
			&& (!wantsDefinition || page.title.startsWith('MediaWiki:Gadget-')));
		const definitionBody = !requestedPage || wantsDefinition ? await generateGadgetsDefinition(repo, site) : '';
		const definition = definitionBody ? { site, title: gadgetsDefinitionTitle, text: formatGadgetsDefinition(definitionBody, commit) } : undefined;
		const candidates = definition ? [...selected, definition] : selected;
		if (!candidates.length) {
			continue;
		}
		const references = definition ? definitionResourceTitles(definition.text) : [];
		const current = await readCurrentPages(createApi(siteKeys[site], INTERFACE_DEPLOY_ATTEMPTS), [...new Set([
			...candidates.map(({ title }) => title),
			...references,
		])]);
		const pending: PlannedInterfaceEdit[] = [];
		for (const page of candidates) {
			const currentPage = current.get(page.title);
			if (!page.text.trim() && !hasInterfaceUnusedMarker(page.title, currentPage)) {
				console.warn(`跳过空的界面产物：${site}/${page.title}`);
				continue;
			}
			const edit = planEdit(page, currentPage);
			if (!edit) {
				continue;
			}
			if (edit.reactivation) {
				pending.push(edit);
			} else if (page.title === gadgetsDefinitionTitle) {
				const previous = currentPage?.revisions?.[0]?.slots?.main?.content;
				if (previous === undefined) {
					throw new Error(`${site} 无法核对现有 Gadgets-definition`);
				}
				const changes = new Map<string, NonNullable<Awaited<ReturnType<typeof readCommit>>>>();
				for (const files of definitionChangePaths(previous, edit.text, site)) {
					const source = await readCommit(files);
					if (source) {
						changes.set(source.sha, source);
					}
				}
				const commits = [...changes.values()];
				if (!commits.length) {
					throw new Error(`${site} 无法确认 Gadgets-definition 变动的源提交和主作者`);
				}
				pending.push({
					...edit,
					text: formatGadgetsDefinition(definitionBody, commit, commits),
					summary: formatInterfaceConfigurationSummary(commits),
				});
			} else if (isInterfaceWidgetTitle(page.title)) {
				const { file, paths } = await findInterfaceWidgetSource(repo, page, provenance);
				const change = await readCommit(paths);
				if (!change) {
					throw new Error(`${site} 无法确认 ${page.title} 的源提交和主作者`);
				}
				pending.push(prepareInterfaceWrite(edit, currentPage, commit, change, provenance, file));
			} else {
				const { file, pkg } = findInterfaceSource(edit, currentPage, provenance);
				const paths = file ? [file] : pkg ? await interfaceArtifactSourcePaths(repo, page.title, pkg) : [];
				const vendor = !file && !pkg ? await readVendor(page.title) : undefined;
				// dbot credits GHIAHistory.json to the commit that wrote the generated file,
				// not to a person inferred from contribution counts inside it.
				const change = vendor?.commit ? await readCommit([], vendor.commit) : paths.length && await readCommit(paths);
				if (!change) {
					throw new Error(`${site} 无法确认 ${page.title} 的源提交和主作者`);
				}
				pending.push(prepareInterfaceWrite(edit, currentPage, commit, change, provenance, vendor?.manifest));
			}
		}
		const defEdit = pending.find((edit) => edit.title === gadgetsDefinitionTitle);
		const assetEdits = pending.filter((edit) => edit.title !== gadgetsDefinitionTitle);
		if (defEdit) {
			const byTitle = new Map(assetEdits.map((edit) => [edit.title, edit]));
			for (const title of references) {
				const page = current.get(title);
				const rev = page?.revisions?.[0];
				const revision = rev?.revid;
				const planned = byTitle.get(title);
				if (!page || page.ns !== 8 || page.invalid || page.redirect
					|| revision && rev.slots?.main?.contentmodel !== definitionResourceModel(title)
					|| !planned && hasInterfaceUnusedMarker(title, page)
					|| !revision && !(page.missing && planned && planned.baseRevision === null)) {
					throw new Error(`${site} 的定义引用未就绪的资源：${title}`);
				}
				checks.push({ site, title, baseRevision: revision ?? null });
			}
		}
		if (wantsDefinition) {
			scanned += 1;
			if (defEdit) {
				edits.push(defEdit);
				if (assetEdits.length) {
					definitionWarnings.push(`${site} 有 ${assetEdits.length} 个小工具资源未同步；请整站部署，不能单独发布定义。`);
				}
			}
		} else {
			scanned += candidates.length;
			edits.push(...pending);
		}
	}
	if (new Set(edits.map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`)).size !== edits.length) {
		throw new Error('MediaWiki 标题归一化后出现重复部署目标');
	}
	await summarize([
		`### 界面部署预览 · \`${commit}\``,
		`扫描 ${scanned} 页，无变化 ${scanned - edits.length} 页，待发布 ${edits.length} 页。`,
		...sites.map((site) => `- ${site}：${edits.filter((edit) => edit.site === site).length} 页待发布`),
		'',
		...definitionWarnings.map((warning) => `- 注意：${warning}`),
		...edits.map(({ site, title, baseRevision }) => `- ${site} \`${title.replaceAll('`', '')}\`（${baseRevision === null ? '新建' : `基准版本 ${baseRevision}`}）`),
	]);
	const retiredEdits = await planUnusedPages(repo, commit, active, edits, provenance.tracked, readCommit, sites, retirementSources);
	if (requestedPage && !wantsDefinition && !selectedResources.some((page) => sites.includes(page.site)) && !retiredEdits.length) {
		console.warn('指定页面不在当前部署资源中，也不需要新打标。');
	}
	if (definitionWarnings.length) {
		throw new Error('不能单独发布定义，待同步资源见预览。');
	}
	return { retiredEdits, edits, checks };
}

async function preparePlanSources(repo: string, commit: string) {
	if (!/^[a-f0-9]{40}$/.test(commit)) {
		throw new Error('界管库提交 SHA 无效');
	}
	const active = await collectInterfacePages(repo, selectedSites, '', true);
	const selectedResources = active.filter(({ title }) => !requestedPage || wantsDefinition
		|| canonicalInterfaceTitle(title) === canonicalInterfaceTitle(requestedPage));
	if (!requestedPage && selectedSites.some((site) => !selectedResources.some((page) => page.site === site && page.text.trim()))) {
		throw new Error('所选站点没有非空的部署资源');
	}
	const provenance = await readInterfaceProvenance(repo);
	const readCommit = await createInterfaceCommitReader(repo, commit);
	const readVendor = await createInterfaceVendorReader(repo, commit);
	const [retired, historic] = wantsDefinition ? [ [], undefined] as const : await Promise.all([
		readRetiredInterfacePaths(repo),
		isInterfaceWidgetTitle(requestedPage) ? undefined : readHistoricalGadgetPublications(repo, commit),
	]);
	return { active, selectedResources, provenance, readCommit, readVendor, retirementSources: { retired, historic } };
}

async function createPlan(repo: string, commit: string, filename: string) {
	const sources = await preparePlanSources(repo, commit);
	const { completed, skipped } = await runInterfaceSites(selectedSites, async (site) => {
		await summarize([`### ${site} 部署计划`]);
		return createSitePlan(repo, commit, [site], sources);
	});
	if (skipped.length) {
		await summarize(skipped.map(({ site, reason }) => `- ${site}：${reason}；跳过本站发布和退役标记。`));
	}
	await writeFile(filename, JSON.stringify({
		commit,
		skippedSites: skipped,
		retiredEdits: completed.flatMap(({ retiredEdits }) => retiredEdits),
		edits: completed.flatMap(({ edits }) => edits),
		checks: completed.flatMap(({ checks }) => checks),
	} satisfies InterfaceDeployPlan));
}

async function assertUpstreamCurrent(commit: string) {
	const head = await fetchJson(
		'https://api.github.com/repos/MoegirlPediaInterfaceAdmins/MoegirlPediaInterfaceCodes/git/ref/heads/master',
		INTERFACE_DEPLOY_ATTEMPTS,
		'读取界管库 master',
		(data) => data as { object?: { sha?: unknown } } | null,
	);
	// A valid response missing the SHA or pointing at a different commit is not transient.
	if (head?.object?.sha !== commit) {
		throw new Error('无法确认预览提交仍是界管库 master；请重新生成部署计划');
	}
}

function checkDefinitions(plan: Pick<InterfaceDeployPlan, 'edits' | 'checks'>) {
	const expectedKeys = new Set(plan.edits.filter(({ title }) => title === gadgetsDefinitionTitle).flatMap(({ site, text }) => definitionResourceTitles(text).map((title) => `${site}/${canonicalInterfaceTitle(title)}`)));
	const actualKeys = new Set(plan.checks.map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`));
	const scheduled = new Set(plan.edits.filter(({ baseRevision }) => baseRevision === null)
		.map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`));
	return actualKeys.size === plan.checks.length && actualKeys.size === expectedKeys.size
		&& plan.checks.every(({ site, title, baseRevision }) => {
			const key = `${site}/${canonicalInterfaceTitle(title)}`;
			return expectedKeys.has(key) && (baseRevision !== null || scheduled.has(key));
		});
}

async function verifyDefinitionResources(
	api: MediaWikiApi,
	checks: InterfaceCheck[],
	scheduledAssets: ReadonlyMap<string, PlannedInterfaceEdit>,
	afterWrites: boolean,
) {
	const dependencies = afterWrites ? checks : checks.filter(({ title }) => !scheduledAssets.has(canonicalInterfaceTitle(title)));
	const current = await readCurrentPages(api, dependencies.map(({ title }) => title));
	for (const { site, title, baseRevision } of dependencies) {
		const page = current.get(title);
		const planned = scheduledAssets.get(canonicalInterfaceTitle(title));
		const rev = page?.revisions?.[0];
		const changed = !page || page.ns !== 8 || page.invalid || page.redirect || page.missing
			|| rev?.slots?.main?.contentmodel !== definitionResourceModel(title)
			|| hasInterfaceUnusedMarker(title, page)
			|| (planned ? !!planInterfaceEdit(planned, page) : rev.revid !== baseRevision);
		if (changed) {
			throw new Error(`${site} ${title} 未达到定义要求的版本；请重新预览。`);
		}
	}
}

async function applyUnusedPlan(commit: string, edits: InterfaceRetirement[], apis: Map<InterfaceSite, MediaWikiApi>) {
	const written: string[] = [];
	const skipped: string[] = [];
	let lastSourceCheck = 0;
	try {
		for (const [site, api] of apis) {
			const entries = edits.filter((edit) => edit.site === site);
			for (let i = 0; i < entries.length; i += 20) {
				const batch = entries.slice(i, i + 20);
				const referenced = batch.some(({ title }) => isInterfaceResourceTitle(title)) ? await readLiveGadgetReferences(api, site) : new Set<string>();
				const current = await readCurrentPages(api, batch.map(({ title }) => title));
				for (const planned of batch) {
					const label = `${site} ${planned.title}`;
					const pageLink = reportPage(site, planned.title);
					if (referenced.has(canonicalInterfaceTitle(planned.title))) {
						skipped.push(`${pageLink}：目前已被线上定义引用。`);
						continue;
					}
					const page = current.get(planned.title);
					const timestamp = formatInterfaceUnusedAt(new Date());
					let next: ReturnType<typeof planInterfaceUnused>;
					try {
						next = planInterfaceUnused(site, planned.title, page, timestamp);
					} catch {
						skipped.push(`${pageLink}：当前版本无法安全打标。`);
						continue;
					}
					if (!next || next.baseRevision !== planned.baseRevision) {
						skipped.push(`${pageLink}：已有标记或基准版本已变；不覆盖。`);
						continue;
					}
					if (Date.now() - lastSourceCheck >= 60_000) {
						await assertUpstreamCurrent(commit);
						lastSourceCheck = Date.now();
					}
					try {
						const { data } = await interfaceSiteRequest('写入退役标记', () => api.postWithToken('csrf', {
							action: 'edit',
							assert: 'user',
							title: next.title,
							text: next.text,
							baserevid: next.baseRevision,
							nocreate: true,
							summary: planned.summary,
							bot: true,
							watchlist: 'nochange',
							maxlag: 5,
						}, { retry: INTERFACE_DEPLOY_ATTEMPTS }));
						assertEditSuccess(data);
					} catch (error) {
						if (warnPageProtection(error, label)) {
							skipped.push(`${pageLink}：页面受保护。`);
							continue;
						}
						recordWriteFailure(label, error instanceof Error ? error.message : String(error));
						throw error;
					}
					written.push(`${pageLink}（${timestamp} UTC）`);
					console.info(`已标记 ${label}（${timestamp} UTC）`);
				}
			}
		}
	} finally {
		await summarize([
			'### 退役标记',
			'',
			`退役标记：已标 ${written.length} 页，跳过 ${skipped.length} 页，未处理 ${edits.length - written.length - skipped.length} 页；本任务未删页。`,
			...written.map((page) => `- 已标：${page}`),
			...skipped.map((page) => `- 跳过：${page}`),
		]);
	}
}

async function prepareSiteApply({ site, commit, edits, retiredEdits, checks }: Omit<InterfaceDeployPlan, 'skippedSites'> & { site: InterfaceSite }) {
	const apis = new Map<InterfaceSite, MediaWikiApi>();
	for (const site of new Set([...edits, ...retiredEdits].map((edit) => edit.site))) {
		apis.set(site, await interfaceSiteRequest('登录', () => createAndLogin(siteKeys[site], 'ibot', INTERFACE_DEPLOY_ATTEMPTS, INTERFACE_DEPLOY_ATTEMPTS)));
	}
	const ordered = edits.filter(({ reactivation }) => reactivation)
		.concat(edits.filter(({ title, reactivation }) => title !== gadgetsDefinitionTitle && !reactivation))
		.concat(edits.filter(({ title }) => title === gadgetsDefinitionTitle));
	const assetsBySite = new Map([site].map((site) => [
		site,
		new Map(ordered.filter((edit) => edit.site === site && edit.title !== gadgetsDefinitionTitle)
			.map((edit) => [canonicalInterfaceTitle(edit.title), edit])),
	]));
	const ready: PlannedInterfaceEdit[] = [];
	for (const [site, api] of apis) {
		const group = ordered.filter((edit) => edit.site === site);
		const dependencies = checks.filter((check) => check.site === site);
		const current = await readCurrentPages(api, group.map(({ title }) => title));
		await verifyDefinitionResources(api, dependencies, assetsBySite.get(site) ?? new Map(), false);
		for (const edit of group) {
			const now = planEdit(edit, current.get(edit.title));
			if (!now) {
				continue; // Already on the planned content; allow recovery from a partial run.
			}
			if (now.baseRevision !== edit.baseRevision) {
				throw new Error(`${site} ${edit.title} 的基准版本已变，未开始写入；请重新预览。`);
			}
			ready.push(edit);
		}
	}
	const pending = ordered.filter((edit) => ready.includes(edit));
	return { site, commit, edits, retiredEdits, checks, pending, apis, assetsBySite };
}

async function applySitePlan({ site: target, commit, edits, retiredEdits, checks, pending, apis, assetsBySite }: Awaited<ReturnType<typeof prepareSiteApply>>) {
	await summarize([`### ${target} 部署结果`]);
	const completed: PlannedInterfaceEdit[] = [];
	let failure: string | undefined;
	let siteUnavailable: InterfaceSiteUnavailableError | undefined;
	let protectionStop: string | undefined;
	let lastSourceCheck = 0;
	for (const [i, { site, title, text, baseRevision, summary }] of pending.entries()) {
		const api = apis.get(site);
		if (!api) {
			throw new Error(`未登录 ${site}`);
		}
		const label = `${site} ${title.replaceAll('`', '')}`;
		if (title === gadgetsDefinitionTitle) {
			try {
				await verifyDefinitionResources(api, checks.filter((check) => check.site === site), assetsBySite.get(site) ?? new Map(), true);
			} catch (error) {
				if (warnRestrictedPageRead(error, label)) {
					protectionStop = `${label} 的依赖页面无法读取；停止后续写入及退役标记。`;
					markTaskIncomplete('后续界面部署及退役标记', protectionStop);
					break;
				}
				if (error instanceof InterfaceSiteUnavailableError) {
					siteUnavailable = error;
				}
				failure = `${label}：无法复核定义引用的资源。`;
				break;
			}
		}
		if (i === 0 || title === gadgetsDefinitionTitle || Date.now() - lastSourceCheck >= 60_000) {
			try {
				await assertUpstreamCurrent(commit);
				lastSourceCheck = Date.now();
			} catch {
				failure = '界管库 master 已变动或无法核对，已停止；请重新预览。';
				break;
			}
		}
		try {
			const { data } = await interfaceSiteRequest('发布界面资源', () => api.postWithToken('csrf', {
				action: 'edit',
				assert: 'user',
				title,
				text,
				...baseRevision === null ? { createonly: true } : { baserevid: baseRevision, nocreate: true },
				summary,
				bot: true,
				watchlist: 'nochange',
				maxlag: 5,
			}, { retry: INTERFACE_DEPLOY_ATTEMPTS }));
			assertEditSuccess(data);
			completed.push(pending[i]);
			console.info(`已发布 ${label}`);
		} catch (error) {
			if (warnPageProtection(error, label)) {
				protectionStop = `${label} 受保护；停止后续依赖写入及退役标记。`;
				markTaskIncomplete('后续界面部署及退役标记', protectionStop);
				break;
			}
			const reason = MediaWikiApiError.is(error)
				? error.errors.map(({ code }) => code).filter((code) => /^[\w-]+$/.test(code)).join(', ')
				: '';
			if (error instanceof InterfaceSiteUnavailableError) {
				siteUnavailable = error;
			}
			recordWriteFailure(label, reason || '无法确认写入结果');
			failure = `${label}（${reason || '无法确认写入结果'}）`;
			break;
		}
	}
	if (!failure && completed.length) {
		try {
			await assertUpstreamCurrent(commit);
		} catch {
			failure = '写入结束时界管库 master 已变动或无法核对；请重新预览。';
		}
	}
	const created = completed.filter(({ baseRevision }) => baseRevision === null).length;
	await summarize([
		'### 界面部署结果',
		'',
		`已确认新建 ${created} 页、更新 ${completed.length - created} 页，已是计划内容 ${edits.length - pending.length} 页，未确认 ${pending.length - completed.length} 页。`,
		...failure ? [`停止原因：${failure}`, '不会自动回滚。请重新跑预览，并检查已写入与未确认页面。'] : [],
		...protectionStop ? [`跳过：${protectionStop}`] : [],
		'',
		...completed.map(({ site, title, baseRevision }) => `- ${baseRevision === null ? '已新建' : '已更新'}：${reportPage(site, title)}`),
		...pending.slice(completed.length).map(({ site, title }) => `- 未确认：${reportPage(site, title)}`),
	]);
	if (failure || protectionStop) {
		await summarize([`退役标记未执行：${retiredEdits.length} 页未处理。`]);
		if (failure) {
			throw siteUnavailable ?? new Error(failure);
		}
		throw new Error(protectionStop);
	} else {
		await applyUnusedPlan(commit, retiredEdits, apis);
	}
}

async function applyPlan(filename: string) {
	if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
		|| process.env.GITHUB_REF !== 'refs/heads/main') {
		throw new Error('只能通过 GitHub Actions 手动触发 main 分支的界面部署');
	}
	const plan = JSON.parse(await readFile(filename, 'utf8')) as InterfaceDeployPlan;
	const { commit, edits, retiredEdits, checks, skippedSites } = plan;
	if (!/^[a-f0-9]{40}$/.test(commit) || !Array.isArray(edits) || !Array.isArray(retiredEdits) || !Array.isArray(checks) || !Array.isArray(skippedSites)) {
		throw new Error('发布计划无效，拒绝写入。');
	}
	const unavailable = new Set(skippedSites.map(({ site }) => site));
	if (unavailable.size !== skippedSites.length || skippedSites.some(({ site, reason }) => !selectedSites.includes(site)
		|| typeof reason !== 'string' || !reason.trim() || /[\r\n]/u.test(reason))
		|| [...edits, ...retiredEdits, ...checks].some(({ site }) => unavailable.has(site))) {
		throw new Error('跳过站点的发布计划无效，拒绝写入。');
	}
	const wanted = canonicalInterfaceTitle(requestedPage);
	if (retiredEdits.some((edit) => !selectedSites.includes(edit.site) || !isInterfaceResourceTitle(edit.title) && !isInterfaceWidgetTitle(edit.title)
		|| wanted && wanted !== canonicalInterfaceTitle(edit.title)
		|| !Number.isSafeInteger(edit.baseRevision) || edit.baseRevision <= 0
		|| typeof edit.summary !== 'string' || !edit.summary.trim() || Buffer.byteLength(edit.summary) > 500)
		|| new Set([...edits, ...retiredEdits].map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`)).size !== edits.length + retiredEdits.length) {
		throw new Error('退役标记计划无效或与发布清单重叠，拒绝写入。');
	}
	if (edits.some((edit) => !isInterfaceResourceTitle(edit.title) && !isInterfaceWidgetTitle(edit.title) && edit.title !== gadgetsDefinitionTitle
			|| !selectedSites.includes(edit.site)
			|| !!requestedPage && canonicalInterfaceTitle(requestedPage) !== canonicalInterfaceTitle(edit.title) || !edit.text.trim()
			|| typeof edit.summary !== 'string' || !edit.summary.trim() || Buffer.byteLength(edit.summary) > 500
			|| edit.title === gadgetsDefinitionTitle && edit.baseRevision === null
			|| edit.baseRevision !== null && (!Number.isSafeInteger(edit.baseRevision) || edit.baseRevision <= 0))
		|| checks.some((check) => !selectedSites.includes(check.site)
			|| !check.title.startsWith('MediaWiki:Gadget-') || !isInterfaceResourceTitle(check.title)
			|| check.baseRevision !== null && (!Number.isSafeInteger(check.baseRevision) || check.baseRevision <= 0))
		|| !checkDefinitions({ edits, checks })) {
		throw new Error('发布清单无效，拒绝写入');
	}

	await summarize([`来源提交：\`${commit}\``, `目标站点：${selectedSites.join('、')}。`, ...skippedSites.map(({ site, reason }) => `- ${site}：${reason}；预览失败，未执行发布和退役标记。`)]);
	// Preflight every reachable site before any writes. Only API availability errors skip a site.
	const { completed: prepared, skipped: preflightSkipped } = await runInterfaceSites(selectedSites.filter((site) => !unavailable.has(site)), (site) => prepareSiteApply({
		site,
		commit,
		edits: edits.filter((edit) => edit.site === site),
		retiredEdits: retiredEdits.filter((edit) => edit.site === site),
		checks: checks.filter((check) => check.site === site),
	}));
	if (preflightSkipped.length) {
		await summarize(preflightSkipped.map(({ site, reason }) => `- ${site}：${reason}；复核失败，未执行发布和退役标记。`));
	}
	const bySite = new Map(prepared.map((entry) => [entry.site, entry]));
	const { completed, skipped } = await runInterfaceSites([...bySite.keys()], async (site) => {
		const entry = bySite.get(site);
		if (!entry) {
			throw new Error(`${site} 缺少已复核的部署计划。`);
		}
		await applySitePlan(entry);
		return site;
	});
	if (skipped.length) {
		await summarize(skipped.map(({ site, reason }) => `- ${site}：${reason}；停止本站剩余发布和退役标记，请核对已写入及未确认页面。`));
	}
	if (!completed.length) {
		throw new Error('所有目标站点均不可用，没有完成任何站点的部署。');
	}
}

await runTask('Interface deploy', async () => {
	const [mode, filename, repo, commit] = process.argv.slice(2);
	if (mode === 'definition' && filename && repo) {
		await previewDefinition(repo, filename);
	} else if (mode === 'plan' && filename && repo && commit) {
		await createPlan(repo, commit, filename);
	} else if (mode === 'apply' && filename) {
		await summarize(['## 界面备用部署报告']);
		try {
			await applyPlan(filename);
		} catch (error) {
			await summarize(['部署未完成。若上面没有具体停止原因，请查看本次运行日志。']);
			throw error;
		}
	} else {
		throw new Error('用法：interface-deploy plan <计划文件> <界管库路径> <提交 SHA>；definition <输出目录> <界管库路径>；或 apply <计划文件>');
	}
});
