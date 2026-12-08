import { readFile, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { type NullEditCategoryScan, nullEditPages, resumeNullEditCategoryScan, startNullEditCategoryScan } from './nulledit.ts';

type Site = 'zh' | 'cm' | 'qiuwen';
type SiteProgress = { phase: 'scan'; scan: NullEditCategoryScan } | { phase: 'edit'; pageIds: number[] } | null;
type Progress = Partial<Record<Site, SiteProgress>>;
type Roots = Partial<Record<Site, Iterable<string>>>;
interface Checkpoint {
	version: 1;
	depth: number;
	sites: Site[];
	progress: Progress;
}

interface CategoryPassOptions {
	concurrency?: number;
	summary?: string;
	tags?: string;
	shouldPause: () => boolean;
	log: (message: string) => void;
}

export async function runNullEditCategoryPass(
	api: MediaWikiApi,
	state: NonNullable<SiteProgress>,
	depth: number,
	{ concurrency = 1, summary, tags, shouldPause, log }: CategoryPassOptions,
): Promise<SiteProgress> {
	let pageIds: number[];
	if (state.phase === 'scan') {
		const finished = await resumeNullEditCategoryScan(api, state.scan, depth, { concurrency, log, shouldPause });
		if (!finished) {
			return state;
		}
		({ pageIds } = state.scan);
		log(`扫描完成：共有 ${pageIds.length} 个成员待零编辑。`);
	} else {
		({ pageIds } = state);
	}
	const count = await nullEditPages(api, pageIds, { concurrency, retry: 50, summary, tags, shouldPause });
	const remaining = pageIds.slice(count);
	log(`本轮零编辑处理 ${count} 个成员，剩余 ${remaining.length} 个。`);
	return remaining.length ? { phase: 'edit', pageIds: remaining } : null;
}

export async function runResumableNullEditCategory(
	sites: Site[],
	depth: number,
	loadRoots: () => Promise<Roots>,
	run: (site: Site, state: NonNullable<SiteProgress>, shouldPause: () => boolean) => Promise<SiteProgress>,
): Promise<void> {
	const input = process.env.NULL_EDIT_CHECKPOINT_INPUT;
	const output = process.env.NULL_EDIT_CHECKPOINT_OUTPUT;
	const deadline = output ? performance.now() + 320 * 60_000 : Infinity;
	const read = input ? await readFile(input, 'utf8') : undefined;
	let checkpoint: Checkpoint;
	if (read !== undefined) {
		checkpoint = JSON.parse(read) as Checkpoint;
		if (checkpoint.version !== 1 || checkpoint.depth !== depth || !Array.isArray(checkpoint.sites)
			|| checkpoint.sites.join(',') !== sites.join(',') || !checkpoint.progress
			|| sites.some((site) => checkpoint.progress[site] === undefined)) {
			throw new Error('分类零编辑断点与当前站点或遍历深度不一致');
		}
	} else {
		const roots = await loadRoots();
		checkpoint = { version: 1, depth, sites, progress: {} };
		for (const site of sites) {
			checkpoint.progress[site] = { phase: 'scan', scan: startNullEditCategoryScan(roots[site] ?? []) };
		}
	}
	const results = await Promise.all(sites.map(async (site) => {
		const state = checkpoint.progress[site];
		return [site, state ? await run(site, state, () => performance.now() >= deadline) : null] as const;
	}));
	const progress = Object.fromEntries(results);
	if (!sites.some((site) => progress[site])) {
		return;
	}
	if (!output) {
		throw new Error('分类零编辑未完成，但未配置断点输出路径');
	}
	const next = JSON.stringify({ ...checkpoint, progress });
	if (read === next) {
		throw new Error('分类零编辑断点没有推进，不启动下一轮');
	}
	await writeFile(output, next, { encoding: 'utf8', flag: 'wx' });
	console.info('分类零编辑尚未完成，已保存续跑进度。');
}
