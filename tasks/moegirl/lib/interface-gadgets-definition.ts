import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { type InterfaceCommit, interfaceCommitLink } from './interface-commit.ts';
import { type CurrentInterfacePage, gadgetsDefinitionTitle, type InterfacePage, type InterfaceSite, isInterfaceResourceTitle, normalizeInterfaceEditText, type PlannedInterfaceEdit } from './interface-deploy.ts';

const flags = ['ResourceLoader', 'hidden', 'default', 'package', 'supportsUrlLoad'];
// Match the option order in the live Gadgets-definition, not YAML key order.
const optionOrder = [
	'ResourceLoader', 'hidden', 'default', 'skins', 'type', 'package',
	'rights', 'peers', 'dependencies', 'actions', 'categories', 'namespaces', 'contentModels', 'supportsUrlLoad',
];
const deployMetadata = ['_sites', '_section', '_files'];
const allowedKey = /^[\w.-]+$/;

function renderOption(name: string, key: string, value: unknown): string | undefined {
	if (flags.includes(key)) {
		if (typeof value !== 'boolean') {
			throw new Error(`${name} 的 ${key} 必须是布尔值`);
		}
		return value ? key : undefined;
	}
	if (key === 'type') {
		if (value !== 'styles' && value !== 'general') {
			throw new Error(`${name} 的 type 无效`);
		}
		// CSS-only gadgets default to styles; general still needs an explicit type.
		return `type=${value}`;
	}
	if (!Array.isArray(value) || value.some((entry: unknown) => key === 'namespaces'
		? typeof entry !== 'number' || !Number.isInteger(entry)
		: typeof entry !== 'string' || !entry.trim() || /[\r\n|=,[\]]/.test(entry))) {
		throw new Error(`${name} 的 ${key} 列表无效`);
	}
	return value.length ? `${key}=${value.join(',')}` : undefined;
}

function renderGadget(name: string, config: Record<string, unknown>): string {
	const options: string[] = [];
	for (const key of Object.keys(config)) {
		if (!optionOrder.includes(key) && !deployMetadata.includes(key)) {
			throw new Error(`${name} 含不支持的选项 ${key}`);
		}
	}
	for (const key of optionOrder) {
		const option = renderOption(name, key, config[key]);
		if (option !== undefined) {
			options.push(option);
		}
	}

	const files = config._files;
	if (!Array.isArray(files) || !files.length || files.some((file: unknown) => typeof file !== 'string' || !file.startsWith('Gadget-') || !isInterfaceResourceTitle(`MediaWiki:${file}`))) {
		throw new Error(`${name} 的 _files 无效`);
	}
	// MediaWiki's parser prepends Gadget-, so _files uses the wiki filename minus that prefix.
	return `* ${name}[${options.join('|')}]|${files.map((file: string) => file.slice('Gadget-'.length)).join('|')}`;
}

async function renderSiteGadget(root: string, name: string, section: string, site: InterfaceSite): Promise<string | undefined> {
	const dir = path.join(root, name);
	const base = parse(await readFile(path.join(dir, 'definition.yaml'), 'utf8')) as Record<string, unknown>;
	if (base._section !== section || !Array.isArray(base._sites)
		|| base._sites.some((candidate) => candidate !== 'zh' && candidate !== 'commons')) {
		throw new Error(`${name} 的站点或分组无效`);
	}
	if (!base._sites.includes(site)) {
		return;
	}
	let override: Record<string, unknown> = {};
	try {
		override = parse(await readFile(path.join(dir, `definition.${site}.yaml`), 'utf8')) as Record<string, unknown>;
	} catch (error) {
		if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
			throw error;
		}
	}
	if (override === null || Array.isArray(override) || typeof override !== 'object'
		|| Object.keys(override).some((key) => key.startsWith('_'))) {
		throw new Error(`${name} 的站点覆盖配置无效`);
	}
	return renderGadget(name, { ...base, ...override });
}

export async function generateGadgetsDefinition(repo: string, site: InterfaceSite): Promise<string> {
	const root = path.join(repo, 'src', 'gadgets');
	const sections = parse(await readFile(path.join(root, 'Gadgets-definition-list.yaml'), 'utf8')) as unknown;
	if (!Array.isArray(sections)) {
		throw new Error('小工具分组列表无效');
	}
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const section of sections as Array<{ name: string; gadgets: string[] }>) {
		if (!allowedKey.test(section.name) || !Array.isArray(section.gadgets)) {
			throw new Error('小工具分组无效');
		}
		const entries: string[] = [];
		for (const name of section.gadgets) {
			if (typeof name !== 'string' || !allowedKey.test(name) || !/[\w]/.test(name) || seen.has(name)) {
				throw new Error(`小工具名无效或重复：${name}`);
			}
			seen.add(name);
			const entry = await renderSiteGadget(root, name, section.name, site);
			if (entry !== undefined) {
				entries.push(entry);
			}
		}
		if (entries.length) {
			lines.push(`== ${section.name} ==\n${entries.join('\n')}`);
		}
	}
	if (!lines.length) {
		throw new Error(`${site} 没有可用的小工具定义`);
	}
	return `${lines.join('\n\n')}\n`;
}

// The legacy banner has one trailing space on the upper rule only.
const definitionBanner = '<!--\n * ------------------------------------------------------------------------- \n'
	+ " * !!!DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n"
	+ ' * -------------------------------------------------------------------------\n -->';

export function formatGadgetsDefinition(body: string, commit: string, changes: readonly InterfaceCommit[] = []): string {
	const links = changes.length ? changes.map((change) => `** ${interfaceCommitLink(change)} by ${change.author}${
		 change.coAuthors.length ? `, co-authored-by: ${change.coAuthors.join(',')}` : ''}`).join('\n')
		: `** 部署：[[GHIA:MoegirlPediaInterfaceCodes/commit/${commit}|${commit.slice(0, 8)}]]`;
	return `${definitionBanner}\n{{GHIAGadgetsDefinition\n|diff =\n${links}\n}}\n\n${body.trim()}\n`;
}

function normalizeGadgetsDefinition(text: string): { lines: string[]; names: Set<string>; resources: string[] } {
	const lines: string[] = [];
	const names = new Set<string>();
	const resources = new Set<string>();
	const body = text.replaceAll('\r\n', '\n').trim().replace(
		/^<!--[\t ]*\n \* -+[\t ]*\n \* !!! ?DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!![\t ]*\n \* -+[\t ]*\n -->\s*\{\{GHIAGadgetsDefinition\n\|diff\s*=[\t ]*\n(?:\*\*[^\n]*\n)+\}\}\s*/,
		'',
	);
	let inSection = false;
	for (const line of body.split('\n').map((content) => content.trim()).filter(Boolean)) {
		const section = /^==\s*([\w.-]+)\s*==$/.exec(line)?.[1];
		if (section) {
			lines.push(`==${section}==`);
			inSection = true;
			continue;
		}
		const gadget = /^\*\s*([\w.-]+)\s*\[([^\]]+)\]\s*\|(.+)$/.exec(line);
		if (!gadget || !inSection || names.has(gadget[1])) {
			throw new Error('Gadgets-definition 有无法识别或重复的条目，拒绝覆盖');
		}
		names.add(gadget[1]);
		const options = gadget[2].split('|').map((option) => option.trim()).sort();
		const files = gadget[3].split('|').map((file) => file.trim());
		for (const file of files) {
			const title = `MediaWiki:Gadget-${file}`;
			if (!isInterfaceResourceTitle(title)) {
				throw new Error(`Gadgets-definition 引用无法验证的资源：${file}`);
			}
			resources.add(title);
		}
		lines.push(`* ${gadget[1]}[${options.join('|')}]|${files.join('|')}`);
	}
	if (!names.size) {
		throw new Error('Gadgets-definition 没有小工具条目，拒绝覆盖');
	}
	return { lines, names, resources: [...resources] };
}

export function definitionChangePaths(previous: string, next: string, site: InterfaceSite): string[][] {
	const a = normalizeGadgetsDefinition(previous);
	const b = normalizeGadgetsDefinition(normalizeInterfaceEditText(next));
	const gadgets = (lines: string[]) => new Map(lines.flatMap((line): Array<[string, string]> => {
		const name = /^\* ([\w.-]+)\[/.exec(line)?.[1];
		return name ? [ [name, line] ] : [];
	}));
	const before = gadgets(a.lines);
	const after = gadgets(b.lines);
	const paths = [...after].filter(([name, line]) => before.get(name) !== line)
		.map(([name]) => [`src/gadgets/${name}/definition.yaml`, `src/gadgets/${name}/definition.${site}.yaml`]);
	const layout = (lines: string[]) => lines.map((line) => line.split('[')[0]).join('\n');
	if (layout(a.lines) !== layout(b.lines)) {
		paths.push(['src/gadgets/Gadgets-definition-list.yaml']);
	}
	return paths;
}

export function definitionResourceTitles(text: string): string[] {
	return normalizeGadgetsDefinition(text).resources;
}

export function planGadgetsDefinition(page: InterfacePage, current: CurrentInterfacePage | undefined): PlannedInterfaceEdit | undefined {
	const rev = current?.revisions?.[0];
	if (page.title !== gadgetsDefinitionTitle || current?.ns !== 8 || current.missing || current.redirect || current.invalid
		|| !rev?.revid || rev.slots?.main?.contentmodel !== 'wikitext' || typeof rev.slots.main.content !== 'string') {
		throw new Error(`无法安全读取 ${page.site} Gadgets-definition`);
	}
	const next = normalizeGadgetsDefinition(normalizeInterfaceEditText(page.text));
	const previous = normalizeGadgetsDefinition(rev.slots.main.content);
	const removed = [...previous.names].filter((name) => !next.names.has(name));
	if (removed.length) {
		throw new Error(`${page.site} Gadgets-definition 候选会移除现有定义：${removed.join('、')}`);
	}
	if (next.lines.join('\n') === previous.lines.join('\n')) {
		return;
	}
	return { ...page, baseRevision: rev.revid };
}
