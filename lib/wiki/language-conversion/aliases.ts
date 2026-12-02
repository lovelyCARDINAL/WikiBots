import { load as loadHtml } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import { normalizeGroupName } from './helpers.ts';

function applyVariantHtmlAliases(
	html: string,
	chunk: string[],
	aliases: Record<string, string>,
	targetMap?: Record<string, string>,
): void {
	const $ = loadHtml(html);
	$('[data-idx]').each((_, el) => {
		const idx = Number.parseInt($(el).attr('data-idx') || '', 10);
		const converted = $(el).text().trim();
		const inputName = chunk[idx];
		const canonical = inputName && targetMap?.[inputName] || inputName;
		if (!canonical || !converted) {
			return;
		}
		if (!(converted in aliases)) {
			aliases[converted] = canonical;
		}
		const norm = normalizeGroupName(converted);
		if (norm && !(norm in aliases)) {
			aliases[norm] = canonical;
		}
	});
}

async function fetchVariantAliasesForChunk(
	api: MediaWikiApi,
	chunk: string[],
	text: string,
	variant: string,
	aliases: Record<string, string>,
	targetMap?: Record<string, string>,
): Promise<void> {
	try {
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
		const html = typeof parseText === 'string' ? parseText : parseText?.['*'] || '';
		if (typeof html === 'string') {
			applyVariantHtmlAliases(html, chunk, aliases, targetMap);
		}
	} catch (err) {
		console.warn(`Failed to generate aliases for variant ${variant}:`, err instanceof Error ? err.message : String(err));
		process.exitCode = 1;
	}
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
	const aliases = Object.create(null) as Record<string, string>;
	for (const groupName of groupNames) {
		const canonical = targetMap?.[groupName] || groupName;
		if (canonical !== groupName && !(groupName in aliases)) {
			aliases[groupName] = canonical;
		}
		const norm = normalizeGroupName(groupName);
		if (norm && !(norm in aliases)) {
			aliases[norm] = canonical;
		}
	}
	if (!groupNames.length) {
		return aliases;
	}

	const variants = ['zh-hans', 'zh-hant', 'zh-cn', 'zh-tw', 'zh-hk'];
	for (let i = 0; i < groupNames.length; i += 100) {
		const chunk = groupNames.slice(i, i + 100);
		const text = chunk.map((name, idx) => `<div data-idx="${idx}">${name}</div>`).join('\n');
		for (const variant of variants) {
			await fetchVariantAliasesForChunk(api, chunk, text, variant, aliases, targetMap);
		}
	}

	return aliases;
}
