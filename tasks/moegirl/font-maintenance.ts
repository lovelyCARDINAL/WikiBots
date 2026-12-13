import { execFileSync } from 'node:child_process';
import process from 'node:process';
import type { MediaWikiApi, MwApiParams } from 'wiki-saikou';
import { createAndLogin } from '#lib/api/createApi.ts';
import { fetchJson } from '#lib/api/fetchJson.ts';
import paginate from '#lib/api/paginate.ts';
import { safePostWithToken } from '#lib/api/retry.ts';
import { runTask } from '#lib/runtime/runTask.ts';

const fontSuffix = /\.(?:ttf|woff2)$/i;
const sites = ['zh', 'cm'] as const;
const interfaceRepo = /^(?:https:\/\/github\.com\/|git@github\.com:)MoegirlPediaInterfaceAdmins\/MoegirlPediaInterfaceCodes(?:\.git)?$/i;

function fontName(name: string): string {
	const normalized = name.replaceAll('_', ' ').normalize('NFC');
	return normalized.slice(0, 1).toUpperCase() + normalized.slice(1);
}

export function referencedFonts(source: string): string[] {
	const names = new Set<string>();
	const pattern = /(?:https?:)?\/\/(?:storage|img)\.moegirl\.org\.cn\/(?:moegirl\/commons|common)\/[\da-f]\/\w{2}\/([^"'\s?&#)]+)|(?:\{\{\s*filepath\s*:|\[\[\s*:?\s*(?:File|Image|文件|檔案|档案|圖像|图像)\s*:)\s*([^|}\]\r\n]+)/gi;
	for (const [, urlName, wikiName] of source.matchAll(pattern)) {
		const name = (urlName ? decodeURIComponent(urlName) : wikiName).trim();
		if (fontSuffix.test(name)) {
			names.add(fontName(name));
		}
	}
	return [...names];
}

export function widgetImportMerge(data: unknown): string {
	if (!data || typeof data !== 'object' || !('merged' in data) || data.merged !== true
		|| !('merge_commit_sha' in data) || typeof data.merge_commit_sha !== 'string' || !/^[a-f0-9]{40}$/.test(data.merge_commit_sha)) {
		throw new Error('MoegirlPediaInterfaceCodes #1282 must be merged before applying font maintenance');
	}
	return data.merge_commit_sha;
}

async function widgetSources(checkout: string, apply: boolean): Promise<string[]> {
	const git = (args: string[]) => execFileSync('git', ['-C', checkout, ...args], {
		encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
	});
	if (!interfaceRepo.test(git(['remote', 'get-url', 'origin']).trim())) {
		throw new Error('Expected a checkout of MoegirlPediaInterfaceCodes');
	}
	const revision = git(['rev-parse', 'HEAD']).trim();
	if (apply) {
		const merged = await fetchJson(
			'https://api.github.com/repos/MoegirlPediaInterfaceAdmins/MoegirlPediaInterfaceCodes/pulls/1282',
			3,
			'读取界管库 #1282 合并状态',
			widgetImportMerge,
			process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : undefined,
		);
		try {
			git(['merge-base', '--is-ancestor', merged, revision]);
		} catch (error) {
			throw new Error('The interface checkout must include the #1282 merge; update/fetch master before applying', { cause: error });
		}
	}
	console.log(`界管库版本：${revision}`);
	const paths = git(['ls-tree', '-r', '--name-only', '-z', revision, '--', 'widgets/zh', 'widgets/commons'])
		.split('\0').filter((path) => /\.(?:wiki|wikitext|css|[cm]?js|[cm]?ts|html)$/i.test(path));
	if (!paths.length) {
		throw new Error('The interface checkout has no Widget sources');
	}
	return paths.map((path) => git(['show', `${revision}:${path}`]));
}

interface Protection {
	type: string;
	level: string;
	expiry: string;
	source?: string;
	cascade?: boolean;
}

interface Page {
	title: string;
	missing?: boolean;
	invalid?: boolean;
	contentmodel?: string;
	protection?: Protection[];
	revisions?: { slots?: { main?: { content?: string } } }[];
}

export function protectionUpdate(current: Protection[], levels: Record<string, string>): MwApiParams | undefined {
	const direct = current.filter((rule) => !rule.source);
	if (Object.entries(levels).every(([type, level]) => direct.some((rule) => rule.type === type
		&& rule.level === level && ['infinity', 'infinite'].includes(rule.expiry)))) {
		return;
	}
	const rules = [...direct.filter((rule) => !Object.hasOwn(levels, rule.type)),
		...Object.entries(levels).map(([type, level]) => ({ type, level, expiry: 'infinite' }))];
	return {
		protections: rules.map(({ type, level }) => `${type}=${level}`).join('|'),
		expiry: rules.map(({ expiry }) => expiry).join('|'),
		...direct.some((rule) => rule.cascade) ? { cascade: true } : {},
	};
}

async function readPages(api: MediaWikiApi, titles: string[], params: MwApiParams = {}): Promise<Page[]> {
	const result: Page[] = [];
	for (let i = 0; i < titles.length; i += 50) {
		const batch = titles.slice(i, i + 50);
		const { data } = await api.post<{ query?: { pages?: Page[] } }>({
			action: 'query', titles: batch, prop: 'info', inprop: 'protection', ...params,
		});
		if (!Array.isArray(data.query?.pages) || data.query.pages.length !== batch.length
			|| data.query.pages.some((page) => page.missing || page.invalid || !page.title || !Array.isArray(page.protection))) {
			throw new Error(`Incomplete page batch: ${batch[0]}`);
		}
		result.push(...data.query.pages);
	}
	return result;
}

async function readFontStyles(api: MediaWikiApi): Promise<Page[]> {
	const titles: string[] = [];
	// Site-maintained styles only; user CSS must not grant upload exemptions.
	for (const ns of [4, 8, 10]) {
		for await (const data of paginate<{ query?: { allpages?: { title: string }[] } }>(api, {
			action: 'query', list: 'allpages', apnamespace: ns, aplimit: 'max', apfilterredir: 'nonredirects',
		})) {
			if (!Array.isArray(data.query?.allpages)) {
				throw new Error(`Incomplete font.css inventory in namespace ${ns}`);
			}
			for (const page of data.query.allpages) {
				if (/(?:^|[/:])font\.css$/i.test(page.title)) {
					titles.push(page.title);
				}
			}
		}
	}
	const pages = await readPages(api, titles, { prop: 'info|revisions', rvprop: 'content', rvslots: 'main' });
	return pages.filter((page) => page.contentmodel === 'sanitized-css');
}

async function readCommonsFonts(api: MediaWikiApi): Promise<string[]> {
	const fonts: string[] = [];
	// Do not filter by MIME: older uploads may have a generic application/octet-stream type.
	for await (const data of paginate<{ query?: { allimages?: { title: string; name: string }[] } }>(api, {
		action: 'query', list: 'allimages', ailimit: 'max', aiprop: 'mime',
	})) {
		if (!Array.isArray(data.query?.allimages)) {
			throw new Error('Incomplete Commons file inventory');
		}
		for (const { title, name } of data.query.allimages) {
			if (fontSuffix.test(name)) {
				fonts.push(title);
			}
		}
	}
	return fonts;
}

export function partitionFonts(titles: string[], approved: Set<string>): { keep: string[]; remove: string[] } {
	const keep: string[] = [];
	const remove: string[] = [];
	for (const title of new Set(titles)) {
		const name = title.replace(/^[^:]+:/, '');
		if (!fontSuffix.test(name)) {
			throw new Error(`Not a font title: ${title}`);
		}
		(approved.has(fontName(name)) ? keep : remove).push(title);
	}
	return { keep, remove };
}

async function protect(api: MediaWikiApi, page: Page, levels: Record<string, string>, apply: boolean): Promise<void> {
	const update = protectionUpdate(page.protection ?? [], levels);
	if (!update) {
		return;
	}
	console.log(`保护：${page.title}`);
	if (apply) {
		const result = await safePostWithToken<{ protect?: { title?: string } }>(api, 'csrf', {
			action: 'protect', title: page.title, ...update,
			reason: '保护站内字体及模板字库配置', watchlist: 'nochange',
		});
		if (!result?.data.protect?.title) {
			throw new Error(`Protection not confirmed: ${page.title}`);
		}
	}
}

async function main(): Promise<void> {
	const [checkout, ...options] = process.argv.slice(2);
	if (!checkout || options.length > 1 || options.some((option) => option !== '--apply')) {
		throw new Error('Usage: npm run bot -- font-maintenance <interface-code-checkout> [--apply]');
	}
	const apply = options.includes('--apply');
	if (apply) {
		const onMain = process.env.GITHUB_ACTIONS === 'true'
			? process.env.GITHUB_REF === 'refs/heads/main'
			: execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim() === 'main';
		if (!onMain) {
			throw new Error('Font maintenance writes are only permitted on WikiBots main');
		}
	}
	const approved = new Set((await widgetSources(checkout, apply)).flatMap(referencedFonts));
	const [zh, cm] = await Promise.all(sites.map((site) => createAndLogin(site, 'abot')));
	const [zhStyles, cmStyles, fonts] = await Promise.all([readFontStyles(zh), readFontStyles(cm), readCommonsFonts(cm)]);
	const styles = [...zhStyles, ...cmStyles];
	if (!zhStyles.length) {
		throw new Error('No Chinese-wiki font.css styles found');
	}
	for (const page of styles) {
		const source = page.revisions?.[0]?.slots?.main?.content;
		if (typeof source !== 'string') {
			throw new Error(`Unreadable stylesheet: ${page.title}`);
		}
		for (const name of referencedFonts(source)) {
			approved.add(name);
		}
	}
	const { keep, remove } = partitionFonts(fonts, approved);
	if (!keep.length) {
		throw new Error('No approved fonts matched the Commons inventory; no writes performed');
	}
	const keptPages = await readPages(cm, keep);
	console.log(`${apply ? '执行' : '预览'}：样式页 ${styles.length}，保留字体 ${keep.length}，删除字体 ${remove.length}`);
	for (const [api, pages] of [ [zh, zhStyles], [cm, cmStyles] ] as const) {
		for (const page of pages) {
			await protect(api, page, { edit: 'sysop', move: 'sysop' }, apply);
		}
	}
	for (const page of keptPages) {
		await protect(cm, page, { move: 'sysop', upload: 'extendedconfirmed' }, apply);
	}
	for (const title of remove) {
		console.log(`删除：${title}`);
		if (apply) {
			const result = await safePostWithToken<{ delete?: { title?: string } }>(cm, 'csrf', {
				action: 'delete', title, reason: '字体不在站内 font.css 或界管库 Widget 的授权清单中', watchlist: 'nochange',
			}, { retry: 1 });
			if (!result?.data.delete?.title) {
				throw new Error(`Deletion not confirmed: ${title}`);
			}
		}
	}
}

if (import.meta.main) {
	await runTask('File/font-maintenance', main);
}
