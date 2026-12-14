import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { MediaWikiApi } from 'wiki-saikou';
import { parse } from 'yaml';
import paginate from '#lib/api/paginate.ts';
import { REVISION_CONTENT_BATCH_SIZE } from '#lib/api/readableRevisions.ts';

type Site = 'zh' | 'cm';
type MessageGroup = [title: string, key: string, sites: Site[]];
type MessageConfig = Record<string, { title?: string[]; site?: Site[] }>;
export const interfaceMessageSuffixes = ['', '/zh-hans', '/zh-cn', '/zh-hant', '/zh-tw', '/zh-hk'];

type GadgetNamesBySite = Record<'zh' | 'commons', string[]>;

export async function readGadgetNamesBySite(repo: string, snapshot?: string): Promise<GadgetNamesBySite> {
	if (snapshot !== undefined) {
		const names = JSON.parse(snapshot) as Partial<GadgetNamesBySite> | null;
		const valid = (list: unknown): list is string[] => Array.isArray(list)
			&& list.length > 0 && list.every((name) => typeof name === 'string' && /^[\w.-]+$/.test(name));
		if (!valid(names?.zh) || !valid(names.commons)) {
			throw new Error('无效的小工具定义清单');
		}
		return { zh: names.zh, commons: names.commons };
	}
	const root = path.join(repo, 'src', 'gadgets');
	const names = { zh: [] as string[], commons: [] as string[] };
	for await (const file of glob('*/definition.yaml', { cwd: root })) {
		const config = parse(await readFile(path.join(root, file), 'utf8')) as { _sites?: unknown } | null;
		if (!Array.isArray(config?._sites)) {
			throw new Error(`小工具定义缺少 _sites：${file}`);
		}
		for (const site of ['zh', 'commons'] as const) {
			if (config._sites.includes(site)) {
				names[site].push(path.dirname(file));
			}
		}
	}
	for (const list of Object.values(names)) {
		list.sort();
	}
	return names;
}

export async function readSharedGadgetNames(repo: string, snapshot?: string): Promise<string[]> {
	const { zh, commons } = await readGadgetNamesBySite(repo, snapshot);
	const onCommons = new Set(commons);
	const shared = zh.filter((name) => onCommons.has(name));
	if (!shared.length) {
		throw new Error('界管库没有同时定义于中文站和共享站的小工具，请检查界管库检出路径及 _sites。');
	}
	return shared;
}

export function buildInterfaceMessagePageGroup(gadgetNames: string[], config: MessageConfig): MessageGroup[] {
	const gadgetPages = gadgetNames.flatMap((name) => interfaceMessageSuffixes
		.map((suffix): MessageGroup => [`MediaWiki:Gadget-${name}${suffix}`, 'Gadget', ['cm'] ]));
	const configPages = Object.entries(config)
		.filter(([key]) => key !== 'Gadget' && key !== 'Widget')
		.flatMap(([key, { title = [], site = [] }]) => title.flatMap((name) => interfaceMessageSuffixes
			.map((suffix): MessageGroup => [`MediaWiki:${name}${suffix}`, key, site])));
	return [...gadgetPages, ...configPages];
}

interface RevisionPage {
	title: string;
	missing?: boolean;
	revisions?: Array<{ timestamp?: string; content: string }>;
}

interface RevisionQuery {
	query?: { normalized?: Array<{ from: string; to: string }>; pages?: RevisionPage[] };
}

/** Read revisions without exceeding the API's title limit or dropping continued results. */
export async function fetchInterfaceMessagePages(
	api: MediaWikiApi,
	titles: string[],
	rvprop: 'timestamp|content' | 'content',
): Promise<Map<string, RevisionPage>> {
	const uniqueTitles = [...new Set(titles)];
	const pages = new Map<string, RevisionPage>();
	const aliases = new Map<string, string>();
	for (let i = 0; i < uniqueTitles.length; i += REVISION_CONTENT_BATCH_SIZE) {
		const batch = uniqueTitles.slice(i, i + REVISION_CONTENT_BATCH_SIZE);
		for await (const { query } of paginate<RevisionQuery>(api, {
			prop: 'revisions',
			titles: batch,
			rvprop,
		}, { retry: 15 })) {
			for (const { from, to } of query?.normalized ?? []) {
				aliases.set(from, to);
			}
			for (const page of query?.pages ?? []) {
				// A continued response can repeat metadata without the revision payload.
				if (page.revisions?.length || !pages.has(page.title)) {
					pages.set(page.title, page);
				}
			}
		}
	}
	for (const [from, to] of aliases) {
		const page = pages.get(to);
		if (page) {
			pages.set(from, page);
		}
	}
	return pages;
}

/** Batch-check both recent messages and older gadget messages before issuing any edits. */
export async function planInterfaceMessageSync(
	source: MediaWikiApi,
	target: MediaWikiApi,
	groups: MessageGroup[],
	cutoff: number,
): Promise<Array<{ title: string; key: string; text: string }>> {
	const targetGroups = groups.filter(([, , sites]) => sites.includes('cm'));
	const sourcePages = await fetchInterfaceMessagePages(source, targetGroups.map(([title]) => title), 'timestamp|content');
	const candidates = targetGroups.flatMap(([title, key]) => {
		const page = sourcePages.get(title);
		const revision = page?.revisions?.[0];
		const timestamp = Date.parse(revision?.timestamp ?? '');
		return !page?.missing && typeof revision?.content === 'string' && Number.isFinite(timestamp)
			&& (timestamp > cutoff || key === 'Gadget')
			? [{ title, key, text: revision.content }]
			: [];
	});
	const targetPages = await fetchInterfaceMessagePages(target, candidates.map(({ title }) => title), 'content');
	return candidates.filter(({ title, text }) => {
		const page = targetPages.get(title);
		const content = page?.revisions?.[0]?.content;
		if (page?.missing === true) {
			return true;
		}
		if (typeof content !== 'string') {
			throw new Error(`无法确认共享站界面消息的当前内容：${title}`);
		}
		return content !== text;
	});
}
