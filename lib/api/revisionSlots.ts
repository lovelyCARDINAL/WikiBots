import type { MwApiParams } from 'wiki-saikou';

const LEGACY_REVISION_OPTIONS = [
	'rvsection', 'rvparse', 'rvexpandtemplates', 'rvgeneratexml', 'rvdiffto', 'rvdifftotext', 'rvdifftotextpst', 'rvcontentformat',
];

function hasValue(field: unknown, value: string): boolean {
	const values = typeof field === 'string' ? field.split('|') : field;
	return Array.isArray(values) && values.includes(value);
}

/** Opt in only for ordinary full-text queries; explicit/legacy requests keep their response contract. */
export function requestMainRevisionSlot(params: MwApiParams, defaults: MwApiParams): MwApiParams | undefined {
	if ((params.action ?? defaults.action) !== 'query' || !hasValue(params.prop, 'revisions')
		|| !hasValue(params.rvprop, 'content') || hasValue(params.rvprop, 'parsetree')) {
		return undefined;
	}
	const formatVersion = params.formatversion === undefined ? defaults.formatversion : params.formatversion;
	if ((params.format ?? defaults.format) !== 'json' || formatVersion !== 2 && formatVersion !== '2') {
		return undefined;
	}
	if (params.rvslots !== undefined || defaults.rvslots !== undefined
		|| !LEGACY_REVISION_OPTIONS.every((key) => params[key] === undefined && defaults[key] === undefined)) {
		return undefined;
	}
	return { ...params, rvslots: 'main' };
}

/** Keep the legacy content field for existing callers; do not flatten explicit slot requests. */
export function exposeMainRevisionContent(data: unknown): void {
	const pages = (data as {
		query?: { pages?: Record<string, { revisions?: unknown }> };
	} | null)?.query?.pages;
	for (const page of Object.values(pages ?? {})) {
		if (!Array.isArray(page?.revisions)) {
			continue;
		}
		for (const revision of page.revisions as Array<{ slots?: { main?: { content?: unknown } }; content?: unknown } | null>) {
			const content = revision?.slots?.main?.content;
			if (revision && revision.content === undefined && typeof content === 'string') {
				revision.content = content;
			}
		}
	}
}
