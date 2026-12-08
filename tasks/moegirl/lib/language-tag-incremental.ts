import { createHash } from 'node:crypto';

export interface LanguageTagRevision {
	revid?: number;
	timestamp?: string;
	content?: string;
}

export interface LanguageTagPage {
	pageid: number;
	title: string;
	ns?: number;
	missing?: boolean;
	redirect?: boolean;
	revisions?: LanguageTagRevision[];
}

// Change this when report semantics change. Template/alias changes are detected separately.
const rulesVersion = '1-cjc-1.0.5';
const reportRow = /^\| \[\[Special:Redirect\/page\/(\d+)\|[^\n]*?\]\] \|\| (.+)$/gmu;
const truncatedMarker = '<!-- WikiBots: language-tag-truncated -->';

export function languageTagRulesKey(rules: ReadonlyMap<string, string>): string {
	return createHash('sha256').update(JSON.stringify([rulesVersion, [...rules].toSorted(([a], [b]) => a.localeCompare(b))])).digest('hex');
}

export function isTruncatedLanguageTagReport(text: string): boolean {
	return text.split('\n').includes(truncatedMarker);
}

export function getLanguageTagCutoff(previous: string | undefined, current: string, baseline: string, key: string): number | undefined {
	const timestamp = Date.parse(previous ?? '');
	return timestamp <= Date.parse(current)
		&& baseline.includes(`<!-- WikiBots: language-tag-rules ${key} -->`)
		&& !isTruncatedLanguageTagReport(baseline)
		? timestamp : undefined;
}

export function getRetainedLanguageTagRows(baseline: string, current: ReadonlyMap<number, LanguageTagPage>) {
	const retained = new Map<number, { title: string; evidence: string }>();
	for (const [, rawId, evidence] of baseline.matchAll(reportRow)) {
		const id = Number(rawId);
		const page = current.get(id);
		if (page) {
			retained.set(id, { title: page.title, evidence });
		}
	}
	return retained;
}

export function needsLanguageTagScan(page: LanguageTagPage, cutoff: number | undefined): boolean {
	const edited = Date.parse(page.revisions?.[0]?.timestamp ?? '');
	return cutoff === undefined || !Number.isFinite(edited) || edited >= cutoff;
}
