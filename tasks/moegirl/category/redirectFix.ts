import type { MediaWikiApi } from 'wiki-saikou';
import Parser from 'wikiparser-node';
import mapLimit from '#lib/runtime/concurrency.ts';
import {
	categoryName,
	escapeParameterEquals,
	literalFieldValue,
	readParameterFields,
	replaceLiteralField,
	updateCategoryParameter,
} from '#lib/wiki/categoryParameters.ts';
import type { ParameterToken, TranscludeToken, WikiToken } from '#lib/wiki/parserTypes.ts';

Parser.config = 'moegirl';

const MOEDIAN_MODIFIERS = new Set(['del', '黑幕', 'heimu', '加粗', 'b']);
const POSITIONAL_PARAMETER_RE = /^[1-9]\d*$/;

function rewriteMoePointArg(arg: ParameterToken, target: string, variants: ReadonlySet<string>): void {
	const [category, display, modifier, ...extra] = readParameterFields(arg, true);
	const original = literalFieldValue(category);
	const value = original?.trim();
	if (original === undefined || !value || extra.length || /[,，]/.test(target)) {
		return;
	}

	const name = categoryName(value);
	if (!name || !variants.has(name) || name === categoryName(target)) {
		return;
	}

	const label = display && literalFieldValue(display);
	const hasModifierOnly = !modifier && label !== undefined && MOEDIAN_MODIFIERS.has(label.trim());
	let result = replaceLiteralField(category, original, target, arg.anon);
	if (!display || hasModifierOnly) {
		const displayName = escapeParameterEquals(value, arg.anon);
		const trimmed = result.trimEnd();
		result = `${trimmed},${displayName}${result.slice(trimmed.length)}`;
	}
	// Keep an explicit label when dropping it would also remove a comment.
	const redundantLabel = !hasModifierOnly && label === target && display.parts.every(({ literal, source }) => literal !== '' || source === '');
	for (const field of redundantLabel ? [modifier] : [display, modifier]) {
		if (field) {
			result += field.separator + field.parts.map(({ source }) => source).join('');
		}
	}
	arg.setValue(result);
}

function updatePositionalCategories(
	template: TranscludeToken,
	target: string,
	variants: ReadonlySet<string>,
	first = 1,
	suffix = '',
): void {
	for (const name of template.getKeys()) {
		const arg = template.getArg(name);
		if (arg && POSITIONAL_PARAMETER_RE.test(name) && Number(name) >= first) {
			updateCategoryParameter(arg, target, variants, suffix);
		}
	}
}

export function updateZhTemplates(wikitext: WikiToken, target: string, variants: ReadonlySet<string>): void {
	if (target.endsWith('配音角色')) {
		const voiceActor = target.slice(0, -'配音角色'.length);
		for (const param of wikitext.querySelectorAll<ParameterToken>('parameter:regex("name, /^(?:声优|聲優|配音)$/")')) {
			updateCategoryParameter(param, voiceActor, variants, '配音角色');
		}
	}

	for (const temp of wikitext.querySelectorAll<TranscludeToken>('template:regex(name, /^Template:萌[点點]$/)')) {
		for (const name of temp.getKeys()) {
			const arg = temp.getArg(name);
			if (arg) {
				rewriteMoePointArg(arg, target, variants);
			}
		}
	}

	for (const temp of wikitext.querySelectorAll<TranscludeToken>('template#Template:Cate')) {
		updatePositionalCategories(temp, target, variants, 2);
	}
}

export function updateCmTemplates(wikitext: WikiToken, target: string, variants: ReadonlySet<string>): void {
	if (target.endsWith('角色')) {
		const work = target.slice(0, -'角色'.length);
		for (const temp of wikitext.querySelectorAll<TranscludeToken>('template:regex(name, /^Template:[虚虛][拟擬]角色\\/作$/)')) {
			updatePositionalCategories(temp, work, variants, 1, '角色');
		}
	}

	for (const temp of wikitext.querySelectorAll<TranscludeToken>('template#Template:作品, template#Template:作品相关文件, template#Template:作品相關文件')) {
		updatePositionalCategories(temp, target, variants);
	}
}

export async function applyRedirectEdits(
	api: MediaWikiApi,
	site: string,
	contentData: Record<number, { content?: string; summary?: string }>,
): Promise<void> {
	await mapLimit(Object.entries(contentData), 5, async ([pageid, { content: text, summary }]) => {
		try {
			const { data } = await api.postWithToken('csrf', {
				action: 'edit',
				pageid,
				text,
				summary,
				minor: true,
				bot: true,
				nocreate: true,
				tags: 'Bot',
				watchlist: 'nochange',
			}, { retry: 50, noCache: true });
			console.log(JSON.stringify(data));
			if (data?.edit?.result && data.edit.result !== 'Success') {
				console.error(`${site} ${pageid} 编辑未成功:`, JSON.stringify(data));
				process.exitCode = 1;
			}
		} catch (error) {
			console.error(`${site} ${pageid} 编辑失败:`, error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		}
	});
}
