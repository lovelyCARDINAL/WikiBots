import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { createAndLogin, createApi } from '#lib/api/createApi.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import {
	canonicalInterfaceTitle, collectInterfacePages, type CurrentInterfacePage, gadgetsDefinitionTitle, type InterfacePage,
	type InterfaceSite, isInterfaceResourceTitle,
	normalizeInterfacePage, type PlannedInterfaceEdit, planInterfaceEdit, selectInterfaceSites,
} from '#moegirl/lib/interface-deploy.ts';
import { formatGadgetsDefinition, generateGadgetsDefinition, planGadgetsDefinition } from '#moegirl/lib/interface-gadgets-definition.ts';

interface InterfaceCheck {
	site: InterfaceSite;
	title: string;
	baseRevision: number;
}
interface InterfaceDeployPlan {
	commit: string;
	edits: PlannedInterfaceEdit[];
	checks: InterfaceCheck[];
}

const siteKeys = { zh: 'zh', commons: 'cm' } as const satisfies Record<InterfaceSite, string>;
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
		const { data } = await api.post<{
			query?: { normalized?: Array<{ from: string; to: string }>; pages?: CurrentInterfacePage[] };
		}>({
			action: 'query',
			prop: 'info|revisions',
			titles: chunk,
			rvprop: 'ids|content|contentmodel',
			rvslots: 'main',
			formatversion: 2,
			maxlag: 5,
		});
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

async function summarize(lines: string[]) {
	const message = lines.join('\n');
	console.info(message);
	if (process.env.GITHUB_STEP_SUMMARY) {
		await appendFile(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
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

async function createPlan(repo: string, commit: string, filename: string) {
	if (!/^[a-f0-9]{40}$/.test(commit)) {
		throw new Error('界管库提交 SHA 无效');
	}
	const resources = await collectInterfacePages(repo, selectedSites, wantsDefinition ? '' : requestedPage);
	const edits: PlannedInterfaceEdit[] = [];
	const checks: InterfaceCheck[] = [];
	const definitionWarnings: string[] = [];
	let scanned = 0;
	for (const site of selectedSites) {
		const selected = resources.filter((page) => page.site === site
			&& (!wantsDefinition || page.title.startsWith('MediaWiki:Gadget-')));
		const definition = !requestedPage || wantsDefinition
			? { site, title: gadgetsDefinitionTitle, text: formatGadgetsDefinition(await generateGadgetsDefinition(repo, site), commit) }
			: undefined;
		const candidates = definition ? [...selected, definition] : selected;
		if (!candidates.length) {
			continue;
		}
		const current = await readCurrentPages(createApi(siteKeys[site]), candidates.map(({ title }) => title));
		const pending = candidates.flatMap((page) => {
			const edit = planEdit(page, current.get(page.title));
			return edit ? [edit] : [];
		});
		if (wantsDefinition) {
			const defEdit = pending.find((edit) => edit.title === gadgetsDefinitionTitle);
			scanned += 1;
			const pendingAssets = pending.filter((edit) => edit.title !== gadgetsDefinitionTitle);
			if (defEdit) {
				edits.push(defEdit);
				if (pendingAssets.length) {
					definitionWarnings.push(`${site} 有 ${pendingAssets.length} 个小工具资源未同步；请整站部署，不能单独发布定义。`);
				} else {
					for (const { title } of selected) {
						const revision = current.get(title)?.revisions?.[0]?.revid;
						if (!revision) {
							throw new Error(`找不到 ${site} ${title} 的基准版本`);
						}
						checks.push({ site, title, baseRevision: revision });
					}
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
	await writeFile(filename, JSON.stringify({ commit, edits, checks } satisfies InterfaceDeployPlan));
	await summarize([
		`### 界面备用部署预览 · \`${commit}\``,
		`扫描 ${scanned} 页，无变化 ${scanned - edits.length} 页，待发布 ${edits.length} 页。`,
		...selectedSites.map((site) => `- ${site}：${edits.filter((edit) => edit.site === site).length} 页待发布`),
		'',
		...definitionWarnings.map((warning) => `- 注意：${warning}`),
		...edits.map(({ site, title, baseRevision }) => `- ${site} \`${title.replaceAll('`', '')}\`（${baseRevision === null ? '新建' : `基准版本 ${baseRevision}`}）`),
	]);
	if (definitionWarnings.length && process.env.INTERFACE_APPLY_REQUESTED === 'true') {
		throw new Error('不能单独发布定义，待同步资源见预览。');
	}
}

async function assertUpstreamCurrent(commit: string) {
	const upstream = await fetch(
		'https://api.github.com/repos/MoegirlPediaInterfaceAdmins/MoegirlPediaInterfaceCodes/git/ref/heads/master',
		{ signal: AbortSignal.timeout(15_000) },
	);
	const head = upstream.ok ? await upstream.json() as { object?: { sha?: string } } : undefined;
	if (head?.object?.sha !== commit) {
		throw new Error('无法确认预览提交仍是界管库 master；请重新生成部署计划');
	}
}

async function applyPlan(filename: string) {
	// 三道门：手动选中发布、GitHub Environment 启用并批准、显式确认外部端已停发。
	if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/main'
		|| process.env.INTERFACE_APPLY_ENABLED !== 'true') {
		throw new Error('备用发布未获准');
	}
	const { commit, edits, checks } = JSON.parse(await readFile(filename, 'utf8')) as InterfaceDeployPlan;
	if (!/^[a-f0-9]{40}$/.test(commit) || !Array.isArray(edits)
		|| edits.some((edit) => !isInterfaceResourceTitle(edit.title) && edit.title !== gadgetsDefinitionTitle
			|| !selectedSites.includes(edit.site)
			|| !!requestedPage && canonicalInterfaceTitle(requestedPage) !== canonicalInterfaceTitle(edit.title) || !edit.text.trim()
			|| edit.title === gadgetsDefinitionTitle && edit.baseRevision === null
			|| edit.baseRevision !== null && (!Number.isSafeInteger(edit.baseRevision) || edit.baseRevision <= 0))
		|| new Set(edits.map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`)).size !== edits.length
		|| !Array.isArray(checks) || checks.some((check) => !wantsDefinition || !selectedSites.includes(check.site)
			|| !check.title.startsWith('MediaWiki:Gadget-') || !isInterfaceResourceTitle(check.title)
			|| !Number.isSafeInteger(check.baseRevision) || check.baseRevision <= 0)
		|| wantsDefinition && edits.some((edit) => !checks.some((check) => check.site === edit.site))) {
		throw new Error('发布清单无效，拒绝写入');
	}

	// 登录所有会被改动的站点，再开始写入；避免一站凭据缺失时另一站先被修改。
	const apis = new Map<InterfaceSite, MediaWikiApi>();
	for (const site of new Set(edits.map((edit) => edit.site))) {
		apis.set(site, await createAndLogin(siteKeys[site], 'ibot'));
	}
	const ordered = edits.filter(({ title }) => title !== gadgetsDefinitionTitle)
		.concat(edits.filter(({ title }) => title === gadgetsDefinitionTitle));
	const ready: PlannedInterfaceEdit[] = [];
	for (const [site, api] of apis) {
		const group = ordered.filter((edit) => edit.site === site);
		const dependencies = checks.filter((check) => check.site === site);
		const current = await readCurrentPages(api, [...group, ...dependencies].map(({ title }) => title));
		for (const { title, baseRevision } of dependencies) {
			const page = current.get(title);
			if (!page || page.redirect || page.missing || page.revisions?.[0]?.revid !== baseRevision) {
				throw new Error(`${site} ${title} 在定义预览后变动，未开始写入；请重新预览。`);
			}
		}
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
	const completed: string[] = [];
	let failure: string | undefined;
	let lastSourceCheck = 0;
	for (const [i, { site, title, text, baseRevision }] of pending.entries()) {
		const api = apis.get(site);
		if (!api) {
			throw new Error(`未登录 ${site}`);
		}
		const label = `${site} ${title.replaceAll('`', '')}`;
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
			const { data } = await api.postWithToken('csrf', {
				action: 'edit',
				assert: 'user',
				title,
				text,
				...baseRevision === null ? { createonly: true } : { baserevid: baseRevision, nocreate: true },
				summary: `界管库备用部署（${commit.slice(0, 12)}）`,
				bot: true,
				watchlist: 'nochange',
				maxlag: 5,
			});
			assertEditSuccess(data);
			completed.push(label);
			console.info(`已发布 ${label}`);
		} catch (error) {
			const reason = MediaWikiApiError.is(error)
				? error.errors.map(({ code }) => code).filter((code) => /^[\w-]+$/.test(code)).join(', ')
				: '';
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
	await summarize([
		'### 界面备用部署结果',
		`已确认写入 ${completed.length} 页，已是预览内容 ${edits.length - pending.length} 页，未确认 ${pending.length - completed.length} 页。`,
		...failure ? [`停止原因：${failure}`, '不会自动回滚。请重新跑预览，并检查已写入与未确认页面。'] : [],
		...completed.map((title) => `- 已写入：${title}`),
		...pending.slice(completed.length).map(({ site, title }) => `- 未确认：${site} ${title.replaceAll('`', '')}`),
	]);
	if (failure) {
		throw new Error(failure);
	}

}

await runTask('Interface deploy', async () => {
	const [mode, filename, repo, commit] = process.argv.slice(2);
	if (mode === 'definition' && filename && repo) {
		await previewDefinition(repo, filename);
	} else if (mode === 'plan' && filename && repo && commit) {
		await createPlan(repo, commit, filename);
	} else if (mode === 'apply' && filename) {
		await applyPlan(filename);
	} else {
		throw new Error('用法：interface-deploy plan <计划文件> <界管库路径> <提交 SHA>；definition <输出目录> <界管库路径>；或 apply <计划文件>');
	}
});
