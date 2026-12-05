import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { Script } from 'node:vm';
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
export const gadgetsDefinitionTitle = 'MediaWiki:Gadgets-definition';

export function canonicalInterfaceTitle(title: string): string {
	return title.replaceAll('_', ' ').replace(/ +/g, ' ');
}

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
	if (title.toLowerCase() === gadgetsDefinitionTitle.toLowerCase()) {
		return gadgetsDefinitionTitle;
	}
	const resource = canonicalInterfaceTitle(title).replaceAll(' ', '_');
	if (!isInterfaceResourceTitle(resource)) {
		throw new Error('请填写一个完整的 MediaWiki JS/CSS/JSON 页面名');
	}
	return resource;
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
		if (requestedPage && canonicalInterfaceTitle(requestedPage) !== canonicalInterfaceTitle(title)) {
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
			if (requestedPage && canonicalInterfaceTitle(requestedPage) !== canonicalInterfaceTitle(`MediaWiki:${filename}`)) {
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

// SpecialWikitext reads _addText to render the interface page's documentation.
// Limit exclusions to standalone edge metadata. Never remove executable JS or other CSS declarations.
const addTextComment = /(?:\/\/[^\S\n]*_addText[^\S\n]*[:=][^\n]*|\/\*\s*\*?\s*_addText\s*[:=][^\n]*?(?:\n[\t ]*)?\*\/)/;
const addTextCssRule = /\._addText\s*\{\s*content\s*:\s*(?:"(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*')\s*;?\s*\}/;

function stripAddTextEdges(text: string, pattern: RegExp, javascript: boolean): string {
	// The separator belongs to the inserted notice. Do not trim any other source text.
	const leading = new RegExp(`^[\\t ]*(?:${pattern.source})[\\t ]*(?:\\n|$)`);
	const trailing = new RegExp(`(?:^|\\n)[\\t ]*(?:${pattern.source})[\\t ]*(?=\\n?$)`);
	const body = text.replace(leading, '');
	const withoutTail = body.replace(trailing, '');
	if (javascript && body !== withoutTail) {
		try {
			// Parsing only, never execution. A pseudo-comment inside a trailing
			// multiline string must not turn a real code change into a no-op.
			new Script(withoutTail);
		} catch {
			return body;
		}
	}
	return withoutTail;
}

// The current GHIA deployer surrounds code with a warning, attribution and paired pre markers.
// Check the complete envelope before ignoring a var declaration or a CSS rule.
const ghiaWarning = /^\/\*\*\n \* -+\n \* !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n \* -+\n \*\/\n/;
const ghiaJsAttribution = /^var _addText\s*=\s*('(?:\\[^\n]|[^'\\\n])*'|"(?:\\[^\n]|[^"\\\n])*");[\t ]*$/;
const ghiaCssAttribution = /^\._addText\s*\{\s*content\s*:\s*('(?:\\[^\n]|[^'\\\n])*'|"(?:\\[^\n]|[^"\\\n])*")\s*;?\s*\}[\t ]*$/;

function readGhiaInterfaceEnvelope(text: string, model: 'js' | 'css'): { warning: string; attribution: string; body: string } | undefined {
	const warning = ghiaWarning.exec(text)?.[0];
	if (!warning) {
		return;
	}
	const afterWarning = text.slice(warning.length);
	const lineBreak = afterWarning.indexOf('\n');
	if (lineBreak === -1) {
		return;
	}
	const metadata = (model === 'js' ? ghiaJsAttribution : ghiaCssAttribution).exec(afterWarning.slice(0, lineBreak))?.[1];
	const attribution = metadata?.slice(1, -1);
	if (!attribution?.startsWith('{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/') || !attribution.endsWith('}}')) {
		return;
	}
	const body = /^\s*\/\* <pre> \*\/[\t ]*\n([\s\S]+)\n[\t ]*\/\* <\/pre> \*\/\s*$/.exec(afterWarning.slice(lineBreak + 1))?.[1].trim();
	return body ? { warning, attribution, body } : undefined;
}

interface InterfaceProvenance {
	tracked: ReadonlySet<string>;
	packageArtifacts: ReadonlyMap<string, string>;
}

/** Use package manifest ownership when a deployed file is build output, not Git source. */
export async function readInterfaceProvenance(repo: string): Promise<InterfaceProvenance> {
	const git = promisify(execFile);
	const { stdout } = await git('git', ['ls-files', '-z', '--', 'src', 'packages'], { cwd: repo });
	const tracked = new Set(stdout.split('\0').filter(Boolean));
	const packageArtifacts = new Map<string, string>();
	for (const manifest of [...tracked].filter((file) => /^packages\/[\w.-]+\/artifacts\.yaml$/.test(file))) {
		const data: unknown = parse(await readFile(path.join(repo, manifest), 'utf8'));
		if (!Array.isArray(data) || data.some((filename: unknown) => typeof filename !== 'string' || !resourceName.test(filename))) {
			throw new Error(`无效产物清单：${manifest}`);
		}
		for (const filename of data as string[]) {
			if (packageArtifacts.has(filename)) {
				throw new Error(`多份包清单声明了相同产物：${filename}`);
			}
			packageArtifacts.set(filename, path.posix.dirname(manifest));
		}
	}
	return { tracked, packageArtifacts };
}

function refreshGhiaAttribution(previous: string, commit: string, title: string, provenance?: InterfaceProvenance): string {
	const file = /^\{\{GHIACode\|page=GHIA:MoegirlPediaInterfaceCodes\/blob\/(?:master|[a-f0-9]{40})\/([\w@./-]+)\|/.exec(previous)?.[1];
	const pkg = provenance?.packageArtifacts.get(title.slice('MediaWiki:'.length));
	const validFile = file && !file.split('/').some((segment) => !segment || segment === '..' || segment === '.')
		&& (!provenance || provenance.tracked.has(file));
	const link = validFile ? `blob/${commit}/${file}` : `tree/${commit}${pkg ? `/${pkg}` : ''}`;
	// zh reads summary; Commons still uses message. Credit the actual fallback publisher.
	return `{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/${link}|user=[[User:星海-interfacebot|星海-interfacebot]]|longId=${commit}|shortId=${commit.slice(0, 8)}|summary=界管库备用部署|message=界管库备用部署}}`;
}

const ghiaJsonWarning = "!!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!";

function isGhiaAttribution(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/') && value.endsWith('}}');
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
	const value: unknown = JSON.parse(text);
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Preserve only an established GHIA envelope; do not silently rewrite ordinary page metadata. */
export function prepareInterfaceWrite(
	edit: PlannedInterfaceEdit,
	current: CurrentInterfacePage | undefined,
	commit: string,
	provenance?: InterfaceProvenance,
): PlannedInterfaceEdit {
	const existing = current?.revisions?.[0]?.slots?.main?.content?.replaceAll('\r\n', '\n');
	if (existing === undefined) {
		return edit;
	}
	const model = edit.title.slice(edit.title.lastIndexOf('.') + 1);
	if (model === 'js' || model === 'css') {
		const envelope = readGhiaInterfaceEnvelope(existing, model);
		if (!envelope) {
			return edit;
		}
		const source = edit.text.replaceAll('\r\n', '\n');
		const body = readGhiaInterfaceEnvelope(source, model)?.body ?? source.trim();
		const metadata = JSON.stringify(refreshGhiaAttribution(envelope.attribution, commit, edit.title, provenance));
		const declaration = model === 'js' ? `var _addText = ${metadata};` : `._addText { content: ${metadata} }`;
		return { ...edit, text: `${envelope.warning}${declaration}\n\n/* <pre> */\n\n${body}\n\n/* </pre> */` };
	}
	if (model === 'json') {
		const old = jsonRecord(existing);
		if (!isGhiaAttribution(old?._addText)) {
			return edit;
		}
		const incoming = jsonRecord(edit.text);
		if (!incoming || Object.hasOwn(incoming, '_addText') && !isGhiaAttribution(incoming._addText)) {
			throw new Error(`无法安全保留 ${edit.site} ${edit.title} 的 GHIA 署名`);
		}
		const preserveWarning = old.__WARNING__ === ghiaJsonWarning;
		if (preserveWarning && Object.hasOwn(incoming, '__WARNING__') && incoming.__WARNING__ !== ghiaJsonWarning) {
			throw new Error(`不能覆盖 ${edit.site} ${edit.title} 的自定义 __WARNING__ 字段`);
		}
		delete incoming._addText;
		return {
			...edit,
			text: JSON.stringify({
				...preserveWarning && { __WARNING__: ghiaJsonWarning },
				_addText: refreshGhiaAttribution(old._addText, commit, edit.title, provenance),
				...incoming,
			}, null, '\t'),
		};
	}
	return edit;
}

function parseJsonAddText(text: string): { omitted: boolean; content: unknown } {
	const value: unknown = JSON.parse(text);
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		return { omitted: false, content: value };
	}
	const { _addText, ...content } = value as Record<string, unknown>;
	if (isGhiaAttribution(_addText) && content.__WARNING__ === ghiaJsonWarning) {
		delete content.__WARNING__;
	}
	return typeof _addText === 'string' ? { omitted: true, content } : { omitted: false, content: value };
}

function sameInterfaceContent(model: string, a: string, b: string): boolean {
	const left = a.replaceAll('\r\n', '\n');
	const right = b.replaceAll('\r\n', '\n');
	if (left === right) {
		return true;
	}
	if (model === 'js' || model === 'css') {
		const leftUnwrapped = readGhiaInterfaceEnvelope(left, model)?.body;
		const rightUnwrapped = readGhiaInterfaceEnvelope(right, model)?.body;
		if (leftUnwrapped !== undefined || rightUnwrapped !== undefined) {
			return (leftUnwrapped ?? left.trim()) === (rightUnwrapped ?? right.trim());
		}
		const metadata = model === 'js'
			? addTextComment
			: new RegExp(`${addTextComment.source}|${addTextCssRule.source}`);
		const leftBody = stripAddTextEdges(left, metadata, model === 'js');
		const rightBody = stripAddTextEdges(right, metadata, model === 'js');
		return (leftBody !== left || rightBody !== right) && leftBody.replace(/\n$/, '') === rightBody.replace(/\n$/, '');
	}
	try {
		const original = parseJsonAddText(left);
		const incoming = parseJsonAddText(right);
		return (original.omitted || incoming.omitted) && isDeepStrictEqual(original.content, incoming.content);
	} catch {
		return false;
	}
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
	return sameInterfaceContent(model, page.text, rev.slots.main.content) ? undefined : { ...page, baseRevision: rev.revid };
}
