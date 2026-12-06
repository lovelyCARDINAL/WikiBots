import type { MwApiParams } from 'wiki-saikou';

const LEGACY_REVISION_OPTIONS = [
	'rvsection', 'rvparse', 'rvexpandtemplates', 'rvgeneratexml', 'rvdiffto', 'rvdifftotext', 'rvdifftotextpst', 'rvcontentformat',
];

function hasValue(field: unknown, value: string): boolean {
	const values = typeof field === 'string' ? field.split('|') : field;
	return Array.isArray(values) && values.includes(value);
}

/** Opt in only for ordinary full-text queries; explicit/legacy requests keep their response contract. */
export function requestMainRevisionSlot(params: MwApiParams, defaultAction: unknown): MwApiParams | undefined {
	if ((params.action ?? defaultAction) === 'query' && hasValue(params.prop, 'revisions')
		&& hasValue(params.rvprop, 'content') && !hasValue(params.rvprop, 'parsetree') && params.rvslots === undefined
		&& (params.format === undefined || params.format === 'json')
		&& params.formatversion !== 1 && params.formatversion !== '1'
		&& LEGACY_REVISION_OPTIONS.every((key) => params[key] === undefined)) {
		return { ...params, rvslots: 'main' };
	}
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
