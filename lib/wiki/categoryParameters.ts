import Parser from 'wikiparser-node';
import type { ParameterToken } from './parserTypes.ts';

interface ParameterPart {
	source: string;
	literal?: string;
}

interface ParameterField {
	separator: string;
	parts: ParameterPart[];
}

export function readParameterFields(arg: ParameterToken, splitOnComma = false): ParameterField[] {
	let field: ParameterField = { separator: '', parts: [] };
	const fields = [field];
	for (const node of arg.lastChild.childNodes) {
		if (node.type === 'text') {
			const [first, ...rest] = splitOnComma ? node.data.split(/([,，])/) : [node.data];
			field.parts.push({ source: first, literal: first });
			for (let index = 0; index < rest.length; index += 2) {
				const text = rest[index + 1];
				field = { separator: rest[index], parts: [{ source: text, literal: text }] };
				fields.push(field);
			}
		} else {
			const literal = node.type === 'comment' ? '' : node.type === 'magic-word' && node.name === '=' ? '=' : undefined;
			field.parts.push({ source: node.toString(), literal });
		}
	}
	return fields;
}

export function literalFieldValue({ parts }: ParameterField): string | undefined {
	if (parts.every(({ literal }) => literal !== undefined)) {
		return parts.map(({ literal }) => literal).join('');
	}
	return undefined;
}

export function escapeParameterEquals(text: string, anonymous: boolean): string {
	return anonymous ? text.replaceAll('=', '{{=}}') : text;
}

export function replaceLiteralField({ parts }: ParameterField, original: string, target: string, anonymous: boolean): string {
	// Preserve surrounding whitespace and keep comments at their original offsets where possible.
	const start = original.length - original.trimStart().length;
	const end = [...original.trimEnd()].length;
	const targetChars = [...target];
	let offset = 0;
	return parts.map(({ source, literal }) => {
		if (!literal) {
			return source;
		}
		const partStart = offset;
		const { length } = [...literal];
		offset += length;
		if (offset <= start || partStart >= end) {
			return source;
		}
		const leading = literal.slice(0, Math.max(0, start - partStart));
		const trailing = literal.slice(literal.length - Math.max(0, offset - end));
		const name = targetChars.slice(Math.max(0, partStart - start), offset >= end ? undefined : offset - start).join('');
		return leading + escapeParameterEquals(name, anonymous) + trailing;
	}).join('');
}

export function categoryName(value: string): string | undefined {
	// Templates supply the category namespace, so prefixes in the parameter are part of its name.
	const normalized = Parser.normalizeTitle(`Category:${value}`);
	return normalized.valid && normalized.fragment === undefined ? normalized.getTitle() : undefined;
}

export function updateCategoryParameter(arg: ParameterToken, target: string, variants: ReadonlySet<string>, suffix = ''): void {
	const [field] = readParameterFields(arg);
	const original = literalFieldValue(field);
	const value = original?.trim();
	if (original === undefined || !value || !target) {
		return;
	}
	const name = categoryName(value + suffix);
	if (name && variants.has(name) && name !== categoryName(target + suffix)) {
		arg.setValue(replaceLiteralField(field, original, target, arg.anon));
	}
}
