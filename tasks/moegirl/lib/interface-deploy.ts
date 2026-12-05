import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';

export const interfaceSites = ['zh', 'commons'] as const;
export type InterfaceSite = (typeof interfaceSites)[number];
export interface InterfacePage {
	site: InterfaceSite;
	title: string;
	text: string;
}
export interface PlannedInterfaceEdit extends InterfacePage {
	baseRevision: number | null;
}

const extension = /\.(?:js|css|json)$/;
const resourceName = /^[^\s:[\]{}|<>"'\\/#]+\.(?:js|css|json)$/u;
const unsupportedDefinition = 'MediaWiki:Gadgets-definition';

export function isInterfaceResourceTitle(title: string): boolean {
	return title.startsWith('MediaWiki:') && resourceName.test(title.slice('MediaWiki:'.length));
}

export function selectInterfaceSites(input: string): readonly InterfaceSite[] {
	if (!input || input === 'all') {
		return interfaceSites;
	}
	if (input === 'zh' || input === 'commons') {
		return [input];
	}
	throw new Error('站点必须为 all、zh 或 commons');
}

export function normalizeInterfacePage(input: string): string {
	const value = input.trim();
	if (!value) {
		return '';
	}
	const title = /^(?:MediaWiki|媒體維基|媒体维基):/i.test(value)
		? `MediaWiki:${value.slice(value.indexOf(':') + 1)}`
		: `MediaWiki:${value}`;
	if (title === unsupportedDefinition) {
		throw new Error('Gadgets-definition 暂由外部部署端生成，不在备用发布范围内');
	}
	if (!isInterfaceResourceTitle(title)) {
		throw new Error('请填写一个完整的 MediaWiki JS/CSS/JSON 页面名');
	}
	return title;
}

async function listFiles(dir: string): Promise<string[]> {
	const files: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const candidate = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			files.push(...await listFiles(candidate));
		} else if (entry.isFile()) {
			files.push(candidate);
		}
	}
	return files.sort();
}

export async function collectInterfacePages(
	repo: string,
	sites: readonly InterfaceSite[],
	page: string,
): Promise<InterfacePage[]> {
	const dist = path.join(repo, 'dist');
	const matches = new Map<string, InterfacePage>();
	const matchFiles = new Map<string, string>();
	const requestedPage = normalizeInterfacePage(page);
	const add = async (site: InterfaceSite, filename: string, file: string) => {
		const title = `MediaWiki:${filename}`;
		if (!isInterfaceResourceTitle(title)) {
			throw new Error(`无法安全映射文件：${file}`);
		}
		if (requestedPage && requestedPage !== title) {
			return;
		}
		const key = `${site}/${title}`;
		const existing = matchFiles.get(key);
		if (existing === file) {
			return;
		}
		if (existing) {
			throw new Error(`重复部署目标：${key}`);
		}
		const text = await readFile(file, 'utf8');
		if (!text.trim()) {
			console.warn(`跳过空的界面产物：${key}`);
			return;
		}
		matches.set(key, { site, title, text });
		matchFiles.set(key, file);
	};

	// Gadget 的 _sites 和 _files 决定站点和资源。JSON 不经编译，使用 Git 中的源文件原文。
	const gadgets = path.join(repo, 'src', 'gadgets');
	const gadgetFiles = new Map<string, string>();
	const candidates = [
		...(await listFiles(path.join(dist, 'gadgets'))).filter((file) => !file.endsWith('.json')),
		...(await listFiles(gadgets)).filter((file) => file.endsWith('.json')),
	];
	for (const file of candidates) {
		const filename = path.basename(file);
		if (!filename.startsWith('Gadget-') || !resourceName.test(filename)) {
			continue;
		}
		if (gadgetFiles.has(filename)) {
			throw new Error(`重复小工具产物：${filename}`);
		}
		gadgetFiles.set(filename, file);
	}
	for (const gadget of await readdir(gadgets, { withFileTypes: true })) {
		if (!gadget.isDirectory()) {
			continue;
		}
		const source = path.join(gadgets, gadget.name);
		const definition = parse(await readFile(path.join(source, 'definition.yaml'), 'utf8')) as {
			_sites?: unknown[];
			_files?: unknown[];
		};
		if (!Array.isArray(definition._sites) || !Array.isArray(definition._files)
			|| definition._sites.some((site) => site !== 'zh' && site !== 'commons')) {
			throw new Error(`无效小工具定义：${gadget.name}`);
		}
		for (const filename of definition._files) {
			if (typeof filename !== 'string' || !filename.startsWith('Gadget-') || !resourceName.test(filename)) {
				throw new Error(`无效小工具文件名：${gadget.name}`);
			}
			if (requestedPage && requestedPage !== `MediaWiki:${filename}`) {
				continue;
			}
			const targetSites = sites.filter((site) => definition._sites?.includes(site));
			if (targetSites.length === 0) {
				continue;
			}
			// _files 也可以引用另一小工具的产物；按文件名查找唯一来源。
			const file = gadgetFiles.get(filename);
			if (!file) {
				throw new Error(`找不到小工具产物：${gadget.name}/${filename}`);
			}
			for (const site of targetSites) {
				await add(site, filename, file);
			}
		}
	}

	for (const site of sites) {
		for (const scope of ['global', 'groups']) {
			const base = path.join(dist, scope, site);
			const files = (await listFiles(base)).filter((file) => !file.endsWith('.json'));
			// TypeScript/PostCSS 不输出 JSON。仅全站脚本目录的 JSON 是站内资源。
			if (scope === 'global') {
				files.push(...(await listFiles(path.join(repo, 'src', scope, site))).filter((file) => file.endsWith('.json')));
			}
			for (const file of files.filter((file) => extension.test(file))) {
				const filename = path.basename(file);
				if (scope === 'groups' && !filename.startsWith('Group-')) {
					throw new Error(`无法映射用户组文件：${file}`);
				}
				await add(site, filename, file);
			}
		}
	}

	if (matches.size === 0 || !requestedPage && sites.some((site) => ![...matches.values()].some((entry) => entry.site === site))) {
		throw new Error('没有找到指定的部署页面');
	}
	return [...matches.values()].sort((a, b) => a.site.localeCompare(b.site) || a.title.localeCompare(b.title));
}

export interface CurrentInterfacePage {
	title: string;
	ns?: number;
	missing?: boolean;
	invalid?: boolean;
	redirect?: boolean;
	revisions?: Array<{ revid?: number; slots?: { main?: { content?: string; contentmodel?: string } } }>;
}

export function planInterfaceEdit(page: InterfacePage, current: CurrentInterfacePage | undefined): PlannedInterfaceEdit | undefined {
	if (!current || current.ns !== 8 || current.invalid || current.redirect) {
		throw new Error(`无法安全读取 ${page.site} ${page.title}`);
	}
	if (current.missing) {
		return { ...page, baseRevision: null };
	}
	const rev = current.revisions?.[0];
	const model = page.title.slice(page.title.lastIndexOf('.') + 1);
	if (!rev?.revid || typeof rev.slots?.main?.content !== 'string'
		|| rev.slots.main.contentmodel !== (model === 'js' ? 'javascript' : model)) {
		throw new Error(`缺少当前版本或页面内容模型不符：${page.site} ${page.title}`);
	}
	return page.text === rev.slots.main.content.replaceAll('\r\n', '\n') ? undefined : { ...page, baseRevision: rev.revid };
}
