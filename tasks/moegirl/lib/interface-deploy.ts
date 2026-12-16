import { execFile } from 'node:child_process';
import { readFile, readdir, readlink } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { Script } from 'node:vm';
import Parser from 'wikiparser-node';
import { parse } from 'yaml';
import type { TranscludeToken } from '#lib/wiki/parserTypes.ts';
import { formatInterfaceEditSummary, type InterfaceCommit } from './interface-commit.ts';
import { isInterfaceVendorManifest } from './interface-vendor.ts';

export const interfaceSites = ['zh', 'commons'] as const;
export type InterfaceSite = (typeof interfaceSites)[number];
export interface InterfacePage {
	site: InterfaceSite;
	title: string;
	text: string;
}
export interface PlannedInterfaceEdit extends InterfacePage {
	baseRevision: number | null;
	summary?: string;
	reactivation?: true;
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

const widgetName = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function isInterfaceWidgetTitle(title: string): boolean {
	return title.startsWith('Widget:') && widgetName.test(title.slice('Widget:'.length));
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
	if (/^(?:Widget|微件):/i.test(value)) {
		const title = `Widget:${value.slice(value.indexOf(':') + 1)}`;
		if (!isInterfaceWidgetTitle(title)) {
			throw new Error('请填写有效的 Widget 页面名');
		}
		return title;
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
	includeEmpty = false,
): Promise<InterfacePage[]> {
	const dist = path.join(repo, 'dist');
	const matches = new Map<string, InterfacePage>();
	const matchFiles = new Map<string, string>();
	const requestedPage = normalizeInterfacePage(page);
	const add = async (site: InterfaceSite, title: string, file: string) => {
		if (!isInterfaceResourceTitle(title) && !isInterfaceWidgetTitle(title)) {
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
		if (!includeEmpty && !text.trim()) {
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
				await add(site, `MediaWiki:${filename}`, file);
			}
		}
	}

	for (const site of sites) {
		const widgetDist = path.join(dist, 'widgets', site);
		const widgetFiles = await readdir(widgetDist, { withFileTypes: true });
		for (const entry of widgetFiles) {
			if (entry.isFile() && entry.name.endsWith('.wiki') && widgetName.test(entry.name.slice(0, -5))) {
				await add(site, `Widget:${entry.name.slice(0, -5)}`, path.join(widgetDist, entry.name));
			}
		}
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
				await add(site, `MediaWiki:${filename}`, file);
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

function readGhiaInterfaceEnvelope(text: string, model: 'js' | 'css'): {
	warning: string;
	attribution: string;
	body: string;
	attributionEnd: number;
} | undefined {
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
	if (!metadata || !attribution?.startsWith('{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/') || !attribution.endsWith('}}')) {
		return;
	}
	const body = /^\s*\/\* <pre> \*\/[\t ]*\n([\s\S]+)\n[\t ]*\/\* <\/pre> \*\/\s*$/.exec(afterWarning.slice(lineBreak + 1))?.[1].trim();
	return body ? { warning, attribution, body, attributionEnd: warning.length + afterWarning.indexOf(metadata) + metadata.length - 1 } : undefined;
}

interface InterfaceProvenance {
	tracked: ReadonlySet<string>;
	packageArtifacts: ReadonlyMap<string, string>;
}

/** Use package manifest ownership when a deployed file is build output, not Git source. */
export async function readInterfaceProvenance(repo: string): Promise<InterfaceProvenance> {
	const git = promisify(execFile);
	const { stdout } = await git('git', ['ls-files', '-z', '--', 'src', 'packages', 'widgets'], { cwd: repo });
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

function isGhiaAttribution(value: unknown): value is string {
	return typeof value === 'string' && value.startsWith('{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/') && value.endsWith('}}');
}

function jsonRecord(text: string): Record<string, unknown> | undefined {
	const value: unknown = JSON.parse(text);
	return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const widgetAttribution = /^<noinclude>(\{\{GHIACode\|page=GHIA:MoegirlPediaInterfaceCodes\/blob\/(?:master|[a-f0-9]{40})\/widgets\/(?:zh|commons)\/[A-Za-z][A-Za-z0-9_-]*\|[^\r\n]*\}\})(?:<\/noinclude>\r?\n|\r?\n)/;

function readGhiaMetadata(title: string, current: CurrentInterfacePage | undefined): {
	text: string;
	metadata: string;
	widget?: true;
	envelope?: NonNullable<ReturnType<typeof readGhiaInterfaceEnvelope>>;
	json?: Record<string, unknown>;
} | undefined {
	const ext = title.slice(title.lastIndexOf('.') + 1);
	const main = current?.revisions?.[0]?.slots?.main;
	if (isInterfaceWidgetTitle(title)) {
		const text = main?.content;
		if (current?.ns !== 274 || current.missing || current.invalid || current.redirect || main?.contentmodel !== 'wikitext' || !text) {
			return;
		}
		const metadata = widgetAttribution.exec(text)?.[1];
		return isGhiaAttribution(metadata) ? { text, metadata, widget: true } : undefined;
	}
	const text = main?.content?.replaceAll('\r\n', '\n');
	if (current?.ns !== 8 || current.missing || current.invalid || current.redirect || !text
		|| main?.contentmodel !== (ext === 'js' ? 'javascript' : ext)) {
		return;
	}
	const envelope = ext === 'js' || ext === 'css' ? readGhiaInterfaceEnvelope(text, ext) : undefined;
	const json = ext === 'json' ? jsonRecord(text) : undefined;
	const metadata = envelope?.attribution ?? json?._addText;
	return isGhiaAttribution(metadata) ? { text, metadata, envelope, json } : undefined;
}

export function readGhiaOriginalLink(title: string, current: CurrentInterfacePage): string | undefined {
	const source = readGhiaMetadata(title, current);
	return source && /^\{\{GHIACode\|page=GHIA:MoegirlPediaInterfaceCodes\/((?:blob|tree)\/[\w@./-]+)\|/.exec(source.metadata)?.[1];
}

export function readGhiaDeploymentCommit(title: string, current: CurrentInterfacePage): string | undefined {
	const source = readGhiaMetadata(title, current);
	return source && /\|longId=([a-f0-9]{40})(?:\||\}\})/.exec(source.metadata)?.[1];
}

export function readGhiaOriginalPath(title: string, current: CurrentInterfacePage): string | undefined {
	return /^blob\/(?:master|[a-f0-9]{40})\/(.+)$/.exec(readGhiaOriginalLink(title, current) ?? '')?.[1];
}

function findUnusedParameters(metadata: string, validate = false) {
	if (!validate && !/\|\s*unusedAt\s*=/.test(metadata)) {
		return [];
	}
	const root = Parser.parse(metadata);
	const template = root.querySelector<TranscludeToken>('template#Template:GHIACode');
	if (!template || String(template) !== metadata) {
		throw new Error('无法安全解析现有 GHIA 退役标记');
	}
	return [...template.getArgs('unusedAt')];
}

export function hasInterfaceUnusedMarker(title: string, current: CurrentInterfacePage | undefined): boolean {
	const source = readGhiaMetadata(title, current);
	return !!source && findUnusedParameters(source.metadata).length > 0;
}

function withoutInterfaceUnusedMarker(title: string, current: CurrentInterfacePage): string | undefined {
	const source = readGhiaMetadata(title, current);
	if (!source) {
		return;
	}
	const parameters = findUnusedParameters(source.metadata);
	if (!parameters.length) {
		return;
	}
	const template = parameters[0].parentNode;
	for (const parameter of parameters) {
		parameter.remove();
	}
	const metadata = String(template);
	if (!isGhiaAttribution(metadata)) {
		throw new Error(`无法安全撤销 ${title} 的 GHIA 退役标记`);
	}
	const { text, envelope, json, widget } = source;
	if (widget) {
		return `<noinclude>${metadata}${text.slice('<noinclude>'.length + source.metadata.length)}`;
	}
	return envelope
		? `${text.slice(0, envelope.attributionEnd - source.metadata.length)}${metadata}${text.slice(envelope.attributionEnd)}`
		: JSON.stringify({ ...json, _addText: metadata }, null, '\t');
}

export function findInterfaceSource(
	page: Pick<InterfacePage, 'site' | 'title'>,
	current: CurrentInterfacePage | undefined,
	provenance?: InterfaceProvenance,
): { file?: string; pkg?: string } {
	const filename = page.title.slice('MediaWiki:'.length);
	const pkg = provenance?.packageArtifacts.get(filename);
	if (pkg) {
		return { pkg };
	}
	const prior = current && readGhiaOriginalPath(page.title, current);
	const valid = (name: string) => /^[\w@./-]+$/.test(name) && !name.split('/').some((part) => !part || part === '.' || part === '..')
		&& (name.startsWith('src/gadgets/') || name.startsWith(`src/global/${page.site}/`) || name.startsWith(`src/groups/${page.site}/`))
		&& name.endsWith(`/${filename}`);
	if (prior && valid(prior) && (!provenance || provenance.tracked.has(prior))) {
		return { file: prior };
	}
	const matched = provenance ? [...provenance.tracked].filter(valid) : [];
	return matched.length === 1 ? { file: matched[0] } : {};
}

export async function findInterfaceWidgetSource(
	repo: string,
	page: Pick<InterfacePage, 'site' | 'title'>,
	provenance: InterfaceProvenance,
): Promise<{ file: string; paths: string[] }> {
	if (!isInterfaceWidgetTitle(page.title)) {
		throw new Error('不是可部署的 Widget 标题');
	}
	const name = page.title.slice('Widget:'.length);
	const candidate = `widgets/${page.site}/${name}`;
	const paths = [candidate];
	if ([...provenance.tracked].some((file) => file.startsWith(`${candidate}/`))) {
		// Commons directories may borrow zh assets but keep a local description.
		const zh = `widgets/zh/${name}`;
		if (page.site === 'commons'
			&& ![...provenance.tracked].some((file) => file.startsWith(`${candidate}/`) && /\.(?:m?js|css)$/.test(file))
			&& [...provenance.tracked].some((file) => file.startsWith(`${zh}/`))) {
			paths.push(zh);
		}
		return { file: candidate, paths };
	}
	if (page.site === 'commons' && provenance.tracked.has(candidate)) {
		const filename = path.join(repo, candidate);
		const target = await readlink(filename).catch((error: { code?: string }) => {
			if (error.code === 'EINVAL') {
				return readFile(filename, 'utf8').then((text) => text.trim());
			}
			throw error;
		});
		const linked = /^\.\.\/zh\/([A-Za-z][A-Za-z0-9_-]*)$/.exec(target)?.[1];
		const file = linked && `widgets/zh/${linked}`;
		if (file && [...provenance.tracked].some((entry) => entry.startsWith(`${file}/`))) {
			return { file, paths: [...paths, file] };
		}
	}
	throw new Error(`无法确认 ${page.site} ${page.title} 的构建来源`);
}

function stripWidgetAttribution(text: string): string {
	return text.replace(widgetAttribution, (header) => /<\/noinclude>\r?\n$/.test(header) ? '' : '<noinclude>');
}

function refreshGhiaAttribution(
	snapshot: string,
	{ file, pkg }: ReturnType<typeof findInterfaceSource>,
	change: InterfaceCommit,
	dbot = false,
	dbotJavaScriptBody = false,
): string {
	const link = file ? `blob/${snapshot}/${file}` : `tree/${snapshot}${pkg ? `/${pkg}` : ''}`;
	const subject = change.subject || '界管库部署';
	const message = dbot ? '' : `|message=${subject}`;
	const commitBody = dbotJavaScriptBody ? change.dbotBody ?? change.body : change.body;
	const body = commitBody ? `|body=${dbot ? `<nowiki>${commitBody}</nowiki>` : commitBody}` : '';
	return `{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/${link}|user=${change.author}|co-authors=${change.coAuthors.join('、')}`
		+ `|longId=${change.sha}|shortId=${change.sha.slice(0, 8)}|summary=${subject}${message}${body}}}`;
}

const defaultGhiaWarning = '/**\n * -------------------------------------------------------------------------\n'
	+ " * !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n"
	+ ' * -------------------------------------------------------------------------\n */\n';

const ghiaJsonWarning = "!!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!";

/** Add standard GHIA metadata to new resources and leave existing unmanaged wrappers untouched. */
export function prepareInterfaceWrite(
	edit: PlannedInterfaceEdit,
	current: CurrentInterfacePage | undefined,
	commit: string,
	change: InterfaceCommit,
	provenance?: InterfaceProvenance,
	generatedManifest?: string,
): PlannedInterfaceEdit {
	const existing = current?.revisions?.[0]?.slots?.main?.content?.replaceAll('\r\n', '\n');
	const model = edit.title.slice(edit.title.lastIndexOf('.') + 1);
	const withSummary = { ...edit, summary: formatInterfaceEditSummary(change) };
	if (isInterfaceWidgetTitle(edit.title)) {
		if (!generatedManifest) {
			throw new Error(`缺少 ${edit.title} 的 Widget 来源`);
		}
		const metadata = refreshGhiaAttribution('master', { file: generatedManifest }, change, true, true);
		const source = stripWidgetAttribution(edit.text.replaceAll('\r\n', '\n')).replace(/\n$/, '');
		const text = source.startsWith('<noinclude>')
			? source.replace('<noinclude>', () => `<noinclude>${metadata}\n`)
			: `<noinclude>${metadata}</noinclude>\n${source}`;
		return { ...withSummary, text };
	}
	const sourceLink = () => generatedManifest ? { file: generatedManifest } : findInterfaceSource(edit, current, provenance);
	if (model === 'js' || model === 'css') {
		const envelope = existing === undefined ? undefined : readGhiaInterfaceEnvelope(existing, model);
		if (!envelope && (existing !== undefined || /\b_addText\b/.test(edit.text))) {
			return withSummary;
		}
		const source = edit.text.replaceAll('\r\n', '\n');
		const body = readGhiaInterfaceEnvelope(source, model)?.body ?? source.trim();
		const attributionSource = generatedManifest && isInterfaceVendorManifest(generatedManifest)
			? { pkg: path.posix.dirname(generatedManifest) } : sourceLink();
		const metadata = JSON.stringify(refreshGhiaAttribution('master', attributionSource, change, true, true)).slice(1, -1)
			.replaceAll('\\"', '"').replaceAll("'", "\\'");
		const header = model === 'js' ? `var _addText = '${metadata}'; ` : `._addText { content: '${metadata}'; } `;
		return { ...withSummary, text: `${envelope?.warning ?? defaultGhiaWarning}${header}\n\n/* <pre> */\n\n${body}${model === 'js' ? ' ' : ''}\n\n/* </pre> */` };
	}
	if (model === 'json') {
		const old = existing === undefined ? undefined : jsonRecord(existing);
		const incoming = jsonRecord(edit.text);
		if (!incoming || Object.hasOwn(incoming, '_addText') && !isGhiaAttribution(incoming._addText)) {
			throw new Error(`无法安全写入 ${edit.site} ${edit.title} 的 JSON 署名`);
		}
		if (Object.hasOwn(incoming, '__WARNING__') && incoming.__WARNING__ !== ghiaJsonWarning) {
			throw new Error(`不能覆盖 ${edit.site} ${edit.title} 的自定义 __WARNING__ 字段`);
		}
		if (old && Object.hasOwn(old, '_addText') && !isGhiaAttribution(old._addText)) {
			throw new Error(`不能覆盖 ${edit.site} ${edit.title} 的自定义 _addText 字段`);
		}
		delete incoming._addText;
		const source = sourceLink();
		const history = source.file === 'src/global/zh/GHIAHistory.json';
		return {
			...withSummary,
			text: JSON.stringify({
				__WARNING__: ghiaJsonWarning,
				_addText: refreshGhiaAttribution(history ? 'master' : commit, source, change, history),
				...incoming,
			}, null, '\t'),
		};
	}
	return withSummary;
}

function validInterfaceUnusedAt(value: string): boolean {
	const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)$/.exec(value);
	if (!m) {
		return false;
	}
	const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`;
	const instant = new Date(iso);
	return Number.isFinite(instant.getTime()) && instant.toISOString() === iso;
}

export function formatInterfaceUnusedAt(date: Date): string {
	const value = date.toISOString().slice(0, 19).replaceAll(/\D/g, '');
	if (!validInterfaceUnusedAt(value)) {
		throw new Error('无法生成 UTC unusedAt 时间');
	}
	return value;
}

export function retiredInterfaceTitle(file: string, site: InterfaceSite): string | undefined {
	const widget = /^widgets\/(zh|commons)\/([A-Za-z][A-Za-z0-9_-]*)(?:\/[^/]+)*$/.exec(file);
	if (widget?.[1] === site) {
		return `Widget:${widget[2]}`;
	}
	const title = `MediaWiki:${path.posix.basename(file)}`;
	if (!isInterfaceResourceTitle(title)) {
		return;
	}
	if (/^src\/gadgets\/[^/]+\/Gadget-[^/]+$/.test(file)
		|| file.startsWith(`src/global/${site}/`) || file.startsWith(`src/groups/${site}/`)) {
		return title;
	}
}

export async function readRetiredInterfacePaths(repo: string): Promise<string[]> {
	const git = promisify(execFile);
	const { stdout } = await git('git', [
		'log', '--full-history', '--diff-filter=D', '--no-renames', '--name-only', '--format=', '-z',
		'HEAD', '--', 'src/gadgets', 'src/global', 'src/groups', 'widgets',
	], { cwd: repo });
	return [...new Set(stdout.split('\0').filter(Boolean))].sort();
}

export function planInterfaceUnused(
	site: InterfaceSite,
	title: string,
	current: CurrentInterfacePage | undefined,
	unusedAt: string,
): (PlannedInterfaceEdit & { baseRevision: number }) | undefined {
	const rev = current?.revisions?.[0];
	if (!validInterfaceUnusedAt(unusedAt) || !rev?.revid
		|| !isInterfaceResourceTitle(title) && !isInterfaceWidgetTitle(title)) {
		throw new Error(`无法为 ${site} ${title} 安全生成退役标记`);
	}
	const source = readGhiaMetadata(title, current);
	if (!source) {
		throw new Error(`${site} ${title} 没有可识别的 GHIA 包装，拒绝标记`);
	}
	const { text, envelope, json, metadata, widget } = source;
	const oldMarkers = findUnusedParameters(metadata, widget);
	if (oldMarkers.length) {
		if (oldMarkers.length === 1 && validInterfaceUnusedAt(oldMarkers[0].value.trim())) {
			return; // Re-run never resets the grace period.
		}
		throw new Error(`${site} ${title} 已有无法校验的 unusedAt，拒绝覆盖`);
	}
	const marker = `|unusedAt=${unusedAt}`;
	const insertAt = widget ? '<noinclude>'.length + metadata.length - 2 : envelope && envelope.attributionEnd - 2;
	const updated = insertAt === undefined
		? JSON.stringify({ ...json, _addText: `${metadata.slice(0, -2)}${marker}}}` }, null, '\t')
		: `${text.slice(0, insertAt)}${marker}${text.slice(insertAt)}`;
	return { site, title, text: updated, baseRevision: rev.revid };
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

// Mirror the confirmed portion of MediaWiki's request normalization (UtfNormal\Validator::cleanUp).
// Do not normalize already stored text or rewrite the outgoing payload.
export function normalizeInterfaceEditText(text: string): string {
	// eslint-disable-next-line no-control-regex -- mirrors the control ranges in replaceForNativeNormalize
	return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '\uFFFD').normalize('NFC');
}

function sameInterfaceBody(model: string, left: string, right: string): boolean {
	if (left === right) {
		return true;
	}
	if (model === 'wikitext') {
		return stripWidgetAttribution(left).replace(/\n$/, '') === stripWidgetAttribution(right).replace(/\n$/, '');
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

function sameInterfaceContent(model: string, proposed: string, stored: string): boolean {
	const left = proposed.replaceAll('\r\n', '\n');
	const right = stored.replaceAll('\r\n', '\n');
	if (sameInterfaceBody(model, left, right)) {
		return true;
	}
	const published = normalizeInterfaceEditText(left);
	return published !== left && sameInterfaceBody(model, published, right);
}

export function planInterfaceEdit(page: InterfacePage, current: CurrentInterfacePage | undefined): PlannedInterfaceEdit | undefined {
	const widget = isInterfaceWidgetTitle(page.title);
	if (!current || current.ns !== (widget ? 274 : 8) || current.invalid || current.redirect) {
		throw new Error(`无法安全读取 ${page.site} ${page.title}`);
	}
	if (current.missing) {
		return page.text.trim() ? { ...page, baseRevision: null } : undefined;
	}
	const rev = current.revisions?.[0];
	const model = widget ? 'wikitext' : page.title.slice(page.title.lastIndexOf('.') + 1);
	if (!rev?.revid || typeof rev.slots?.main?.content !== 'string'
		|| rev.slots.main.contentmodel !== (model === 'js' ? 'javascript' : model)) {
		throw new Error(`缺少当前版本或页面内容模型不符：${page.site} ${page.title}`);
	}
	if (!page.text.trim() || sameInterfaceContent(model, page.text, rev.slots.main.content)) {
		const text = withoutInterfaceUnusedMarker(page.title, current);
		return text === undefined ? undefined : {
			...page, text, baseRevision: rev.revid, reactivation: true, summary: '界管库部署：撤销停用标记',
		};
	}
	return { ...page, baseRevision: rev.revid };
}
