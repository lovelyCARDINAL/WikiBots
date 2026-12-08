import { createHash } from 'node:crypto';
import { getHttpStatus, getRepoFile, putRepoFile, type RepoFile } from '#lib/api/githubContents.ts';
import type { Finding, LanguageTagReportPage } from './language-tag-report.ts';

interface LanguageTagRevision {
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

interface StoredFindings {
	rulesKey: string;
	findings: Record<string, Finding[]>;
}

const snapshotPath = 'data/moegirl-language-tags.json';
// Change this when detection behavior changes. Template/alias changes are detected separately.
const rulesVersion = '1-cjc-1.0.5';

export function languageTagRulesKey(rules: ReadonlyMap<string, string>): string {
	return createHash('sha256').update(JSON.stringify([rulesVersion, [...rules].toSorted(([a], [b]) => a.localeCompare(b))])).digest('hex');
}

export function getLanguageTagCutoff(previous: string | undefined, current: string, storedKey: string | undefined, key: string): number | undefined {
	const timestamp = Date.parse(previous ?? '');
	return timestamp <= Date.parse(current) && storedKey === key ? timestamp : undefined;
}

function isFinding(value: unknown): value is Finding {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const fields = value as Record<string, unknown>;
	return (fields.language === 'ja' || fields.language === 'ko' || fields.language === 'vi' || fields.language === 'zh')
		&& (fields.part === undefined || typeof fields.part === 'string')
		&& ['template', 'reason', 'characters', 'snippet'].every((key) => typeof fields[key] === 'string');
}

export function parseLanguageTagSnapshot(content: string): StoredFindings {
	const value: unknown = JSON.parse(content);
	if (value && typeof value === 'object' && 'rulesKey' in value && typeof value.rulesKey === 'string'
		&& 'findings' in value && value.findings && typeof value.findings === 'object' && !Array.isArray(value.findings)
		&& Object.entries(value.findings).every(([id, entries]) => /^[1-9]\d*$/u.test(id) && Number.isSafeInteger(Number(id)) && Array.isArray(entries) && entries.every(isFinding))) {
		return value as StoredFindings;
	}
	throw new Error(`无效的语言标记巡查数据：${snapshotPath}`);
}

export async function readLanguageTagSnapshot(): Promise<{ file?: RepoFile; data?: StoredFindings }> {
	let file: RepoFile;
	try {
		file = await getRepoFile(snapshotPath);
	} catch (error) {
		if (getHttpStatus(error) === 404) {
			return {};
		}
		throw error;
	}
	return { file, data: parseLanguageTagSnapshot(file.content) };
}

export function mergeLanguageTagFindings(
	previous: StoredFindings | undefined,
	current: ReadonlyMap<number, LanguageTagPage>,
	scanned: LanguageTagReportPage[],
): LanguageTagReportPage[] {
	const rows = new Map<number, LanguageTagReportPage>();
	for (const [id, findings] of Object.entries(previous?.findings ?? {})) {
		const page = current.get(Number(id));
		if (page && findings.length) {
			rows.set(page.pageid, { pageid: page.pageid, title: page.title, findings });
		}
	}
	for (const page of scanned) {
		if (page.findings.length) {
			rows.set(page.pageid, page);
		} else {
			rows.delete(page.pageid);
		}
	}
	return [...rows.values()];
}

export async function saveLanguageTagSnapshot(file: RepoFile | undefined, pages: LanguageTagReportPage[], rulesKey: string): Promise<void> {
	const findings = Object.fromEntries(pages.toSorted((a, b) => a.pageid - b.pageid).map(({ pageid, findings }) => [pageid, findings]));
	const content = `${JSON.stringify({ rulesKey, findings })}\n`;
	if (content !== file?.content) {
		await putRepoFile(snapshotPath, {
			content,
			sha: file?.sha,
			message: 'auto: update Moegirl language tag findings',
		});
	}
}

export function needsLanguageTagScan(page: LanguageTagPage, cutoff: number | undefined): boolean {
	const edited = Date.parse(page.revisions?.[0]?.timestamp ?? '');
	return cutoff === undefined || !Number.isFinite(edited) || edited >= cutoff;
}
