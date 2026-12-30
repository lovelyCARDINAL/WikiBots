import { load as loadHtml } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import { isParseUnavailable } from '#lib/api/mediaWikiApi.ts';
import { getSupportedLangCodes, normalizeGroupName } from './helpers.ts';

function renderGroupNames(names: string[]): string {
	return names.map((name, index) => {
		const escaped = name.replace(/[\r\n&<>[\]{}'=*#:;|~_]/g, (character) => `&#${character.charCodeAt(0)};`);
		return `<div data-idx="${index}">${escaped}</div>`;
	}).join('\n');
}

async function fetchVariantAliasesForChunk(
	api: MediaWikiApi,
	chunk: string[],
	text: string,
	variant: string,
	registerAlias: (alias: string, groupName: string) => void,
): Promise<void> {
	const { data } = await api.post<{
		parse?: { text?: string | { '*'?: string } };
	}>({
		action: 'parse',
		text,
		contentmodel: 'wikitext',
		prop: 'text',
		uselang: variant,
		variant,
	}, { retry: 25 });
	const parseText = data?.parse?.text;
	const html = typeof parseText === 'string' ? parseText : parseText?.['*'] ?? '';
	const $ = loadHtml(html);
	const seenIndices = new Set<number>();
	for (const element of $('[data-idx]')) {
		const index = Number.parseInt($(element).attr('data-idx') ?? '', 10);
		const groupName = chunk[index];
		if (!groupName || seenIndices.has(index)) {
			throw new Error(`Unexpected group name index in alias conversion for ${variant}`);
		}
		seenIndices.add(index);
		registerAlias($(element).text().trim(), groupName);
	}
	if (seenIndices.size !== chunk.length) {
		throw new Error(`Incomplete group name conversion for ${variant}: ${seenIndices.size}/${chunk.length}`);
	}
}

function createAliasRegistry(groupNames: string[], targetMap?: Record<string, string>) {
	const redirects = Object.create(null) as Record<string, string>;
	const aliases = Object.create(null) as Record<string, string>;
	const exactNames = new Set(groupNames);
	const ambiguousAliases = new Set<string>();
	const getCanonical = (name: string): string => targetMap && Object.hasOwn(targetMap, name) ? targetMap[name] : name;

	function registerAlias(alias: string, groupName: string): void {
		if (!alias) {
			return;
		}
		const canonical = getCanonical(groupName);
		for (const name of new Set([alias, normalizeGroupName(alias)])) {
			// Exact CGroup titles and wiki redirects take priority over inferred aliases.
			if (!name || exactNames.has(name) || ambiguousAliases.has(name)) {
				continue;
			}
			const previous = aliases[name];
			if (previous && previous !== canonical) {
				delete aliases[name];
				ambiguousAliases.add(name);
			} else {
				aliases[name] = canonical;
			}
		}
	}

	for (const groupName of groupNames) {
		const canonical = getCanonical(groupName);
		if (canonical !== groupName) {
			redirects[groupName] = canonical;
		}
		registerAlias(groupName, groupName);
	}
	return { redirects, aliases, registerAlias };
}

/**
 * Use MediaWiki `action=parse` across zh variants to build simplified/traditional
 * alias mappings for all canonical CGroup names.
 */
export async function buildConversionAliases(
	api: MediaWikiApi,
	groupNames: string[],
	targetMap?: Record<string, string>,
): Promise<Record<string, string>> {
	const { redirects, aliases, registerAlias } = createAliasRegistry(groupNames, targetMap);
	const variants = [...getSupportedLangCodes()].filter((variant) => variant !== 'zh');
	try {
		for (let i = 0; i < groupNames.length; i += 100) {
			const chunk = groupNames.slice(i, i + 100);
			const text = renderGroupNames(chunk);
			for (const variant of variants) {
				await fetchVariantAliasesForChunk(api, chunk, text, variant, registerAlias);
			}
		}
	} catch (error) {
		if (!isParseUnavailable(error)) {
			throw error;
		}
		console.warn('CGroup alias conversion unavailable; using only explicit redirects:', error instanceof Error ? error.message : String(error));
		return redirects;
	}

	return Object.assign(aliases, redirects);
}

/** Resolve missing names to exact, usable simplified CGroup names. */
export async function resolveSimplifiedGroupNames(
	api: MediaWikiApi,
	missingGroups: string[],
	groupRules: Record<string, string[]>,
): Promise<Record<string, string>> {
	const groups = missingGroups.filter((group) => /\p{Script=Han}/u.test(group));
	const resolved = Object.create(null) as Record<string, string>;
	try {
		for (let i = 0; i < groups.length; i += 100) {
			const chunk = groups.slice(i, i + 100);
			await fetchVariantAliasesForChunk(api, chunk, renderGroupNames(chunk), 'zh-hans', (simplified, original) => {
				if (Object.hasOwn(groupRules, simplified)) {
					resolved[original] = simplified;
				}
			});
		}
	} catch (error) {
		if (!isParseUnavailable(error)) {
			throw error;
		}
		return {};
	}
	return resolved;
}
