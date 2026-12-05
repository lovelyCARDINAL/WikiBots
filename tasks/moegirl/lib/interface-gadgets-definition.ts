import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { type InterfaceSite, isInterfaceResourceTitle } from './interface-deploy.ts';

const flags = ['ResourceLoader', 'hidden', 'default', 'package', 'supportsUrlLoad'];
const lists = ['skins', 'actions', 'categories', 'namespaces', 'contentModels', 'rights', 'peers', 'dependencies'];
const deployMetadata = ['_sites', '_section', '_files'];
const allowedKey = /^[\w.-]+$/;

function renderGadget(name: string, config: Record<string, unknown>): string {
	const options: string[] = [];
	for (const key of Object.keys(config)) {
		if (!flags.includes(key) && !lists.includes(key) && !deployMetadata.includes(key) && key !== 'type') {
			throw new Error(`${name} 含不支持的选项 ${key}`);
		}
	}
	for (const flag of flags) {
		const value = config[flag];
		if (typeof value !== 'boolean') {
			throw new Error(`${name} 的 ${flag} 必须是布尔值`);
		}
		if (value) {
			options.push(flag);
		}
	}
	if (config.type !== 'styles' && config.type !== 'general') {
		throw new Error(`${name} 的 type 无效`);
	}
	// CSS-only gadgets default to styles in MediaWiki; even general must be explicit.
	options.push(`type=${config.type}`);
	for (const key of lists) {
		const values = config[key];
		if (!Array.isArray(values) || values.some((value: unknown) => key === 'namespaces'
			? typeof value !== 'number' || !Number.isInteger(value)
			: typeof value !== 'string' || !value.trim() || /[\r\n|=,[\]]/.test(value))) {
			throw new Error(`${name} 的 ${key} 列表无效`);
		}
		if (values.length > 0) {
			options.push(`${key}=${values.join(',')}`);
		}
	}
	const files = config._files;
	if (!Array.isArray(files) || !files.length || files.some((file: unknown) => typeof file !== 'string' || !file.startsWith('Gadget-') || !isInterfaceResourceTitle(`MediaWiki:${file}`))) {
		throw new Error(`${name} 的 _files 无效`);
	}
	// MediaWiki's parser prepends Gadget-, so _files uses the wiki filename minus that prefix.
	return `* ${name} [${options.join(' | ')}] | ${files.map((file: string) => file.slice('Gadget-'.length)).join(' | ')}`;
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
			const dir = path.join(root, name);
			const base = parse(await readFile(path.join(dir, 'definition.yaml'), 'utf8')) as Record<string, unknown>;
			if (base._section !== section.name || !Array.isArray(base._sites)
				|| base._sites.some((candidate) => candidate !== 'zh' && candidate !== 'commons')) {
				throw new Error(`${name} 的站点或分组无效`);
			}
			if (!base._sites.includes(site)) {
				continue;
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
			entries.push(renderGadget(name, { ...base, ...override }));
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
