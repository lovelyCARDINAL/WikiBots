import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { createAndLogin, createApi } from '#lib/api/createApi.ts';
import { assertEditSuccess } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import {
	collectInterfacePages, type CurrentInterfacePage, type InterfaceSite, isInterfaceResourceTitle,
	normalizeInterfacePage, type PlannedInterfaceEdit, planInterfaceEdit, selectInterfaceSites,
} from '#moegirl/lib/interface-deploy.ts';
import { generateGadgetsDefinition } from '#moegirl/lib/interface-gadgets-definition.ts';

interface InterfaceDeployPlan {
	commit: string;
	edits: PlannedInterfaceEdit[];
}

const siteKeys = { zh: 'zh', commons: 'cm' } as const satisfies Record<InterfaceSite, string>;
const selectedSites = selectInterfaceSites(process.env.INTERFACE_SITE ?? '');
const requestedPage = (process.env.INTERFACE_PAGE ?? '').trim();
const wantsDefinition = /^(?:(?:MediaWiki|媒体维基|媒體維基):)?Gadgets-definition$/i.test(requestedPage);

function canonicalTitle(title: string): string {
	return title.replaceAll('_', ' ');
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
		console.info(`${site}：已生成 Gadgets-definition 候选，仅预览，不发布`);
	}
}

async function createPlan(repo: string, commit: string, filename: string) {
	if (wantsDefinition) {
		if (process.env.INTERFACE_APPLY_REQUESTED === 'true') {
			throw new Error('Gadgets-definition 只能预览，暂不发布');
		}
		await summarize(['Gadgets-definition 候选可在本次运行的构建产物下载，未写入 Wiki。']);
		return;
	}
	if (!/^[a-f0-9]{40}$/.test(commit)) {
		throw new Error('界管库提交 SHA 无效');
	}
	const pages = await collectInterfacePages(repo, selectedSites, requestedPage);
	const edits: PlannedInterfaceEdit[] = [];
	for (const site of selectedSites) {
		const selected = pages.filter((page) => page.site === site);
		if (selected.length === 0) {
			continue;
		}
		const api = createApi(siteKeys[site]);
		for (let i = 0; i < selected.length; i += 20) {
			const chunk = selected.slice(i, i + 20);
			const { data } = await api.post<{
				query?: { normalized?: Array<{ from: string; to: string }>; pages?: CurrentInterfacePage[] };
			}>({
				action: 'query',
				prop: 'info|revisions',
				titles: chunk.map(({ title }) => title),
				rvprop: 'ids|content|contentmodel',
				rvslots: 'main',
				formatversion: 2,
				maxlag: 5,
			});
			const normalized = new Map(data.query?.normalized?.map(({ from, to }) => [from, to]));
			const byTitle = new Map(data.query?.pages?.map((page) => [canonicalTitle(page.title), page]));
			for (const page of chunk) {
				const edit = planInterfaceEdit(page, byTitle.get(canonicalTitle(normalized.get(page.title) ?? page.title)));
				if (edit) {
					edits.push(edit);
				}
			}
		}
	}
	if (new Set(edits.map(({ site, title }) => `${site}/${canonicalTitle(title)}`)).size !== edits.length) {
		throw new Error('MediaWiki 标题归一化后出现重复部署目标');
	}
	await writeFile(filename, JSON.stringify({ commit, edits } satisfies InterfaceDeployPlan));
	await summarize([
		`### 界面备用部署预览 · \`${commit}\``,
		`扫描 ${pages.length} 页，无变化 ${pages.length - edits.length} 页，待发布 ${edits.length} 页。`,
		...selectedSites.map((site) => `- ${site}：${edits.filter((edit) => edit.site === site).length} 页待发布`),
		'',
		...edits.map(({ site, title, baseRevision }) => `- ${site} \`${title.replaceAll('`', '')}\`（${baseRevision === null ? '新建' : `基准版本 ${baseRevision}`}）`),
	]);
}

async function applyPlan(filename: string) {
	// 三道门：手动选中发布、GitHub Environment 启用并批准、显式确认外部端已停发。
	if (process.env.GITHUB_ACTIONS !== 'true' || process.env.GITHUB_REF !== 'refs/heads/main'
		|| process.env.INTERFACE_APPLY_ENABLED !== 'true') {
		throw new Error('备用发布未获准');
	}
	const { commit, edits } = JSON.parse(await readFile(filename, 'utf8')) as InterfaceDeployPlan;
	const page = normalizeInterfacePage(requestedPage);
	if (!/^[a-f0-9]{40}$/.test(commit) || !Array.isArray(edits)
		|| edits.some((edit) => !isInterfaceResourceTitle(edit.title) || !selectedSites.includes(edit.site)
			|| !!page && page !== edit.title || !edit.text.trim()
			|| edit.baseRevision !== null && (!Number.isSafeInteger(edit.baseRevision) || edit.baseRevision <= 0))
		|| new Set(edits.map(({ site, title }) => `${site}/${canonicalTitle(title)}`)).size !== edits.length) {
		throw new Error('发布清单无效，拒绝写入');
	}

	const upstream = await fetch(
		'https://api.github.com/repos/MoegirlPediaInterfaceAdmins/MoegirlPediaInterfaceCodes/git/ref/heads/master',
		{ signal: AbortSignal.timeout(15_000) },
	);
	const head = upstream.ok ? await upstream.json() as { object?: { sha?: string } } : undefined;
	if (head?.object?.sha !== commit) {
		throw new Error('无法确认预览提交仍是界管库 master；请重新生成部署计划');
	}

	// 登录所有会被改动的站点，再开始写入；避免一站凭据缺失时另一站先被修改。
	const apis = new Map<InterfaceSite, MediaWikiApi>();
	for (const site of new Set(edits.map((edit) => edit.site))) {
		apis.set(site, await createAndLogin(siteKeys[site], 'ibot'));
	}
	const failed: string[] = [];
	for (const { site, title, text, baseRevision } of edits) {
		const api = apis.get(site);
		if (!api) {
			throw new Error(`未登录 ${site}`);
		}
		const label = `${site} ${title.replaceAll('`', '')}`;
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
			console.info(`已发布 ${label}`);
		} catch (error) {
			const reason = MediaWikiApiError.is(error)
				? error.errors.map(({ code }) => code).filter((code) => /^[\w-]+$/.test(code)).join(', ')
				: '';
			failed.push(`${label}（${reason || '无法确认写入结果'}）`);
			console.warn(failed.at(-1));
		}
	}
	await summarize([
		'### 界面备用部署结果',
		`已确认发布 ${edits.length - failed.length} 页，${failed.length} 页未确认。`,
		...failed.map((entry) => `- ${entry}`),
	]);
	if (failed.length) {
		throw new Error(`${failed.length} 页未确认发布，请查看报告`);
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
