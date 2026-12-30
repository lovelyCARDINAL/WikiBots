import { createHash } from 'node:crypto';
import { getRepoFileSha, putRepoFile, type RepoFile } from '#lib/api/githubContents.ts';
import logger from '#lib/runtime/logger.ts';
import { readDataBytes } from '#lib/runtime/readData.ts';
import { languageTagReportMarker, type Finding, type LanguageTagReportPage } from './language-tag-report.ts';

interface LanguageTagRevision {
	revid?: number;
	timestamp?: string;
	content?: string;
	user?: string;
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
	scannedAt?: string;
	reportPageId?: number;
	scannedPageIds: number[];
	findings: Record<string, Finding[]>;
}

export const languageTagNamespaces = [0, 10, 114, 116, 118] as const;
const namespaceIds: ReadonlySet<number> = new Set(languageTagNamespaces);

export function isLanguageTagNamespace(ns: number | undefined): boolean {
	return ns !== undefined && namespaceIds.has(ns);
}

export function isValidLanguageTagPageId(id: unknown): id is number {
	return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

export function reportBelongsToLanguageBot(page: LanguageTagPage, savedPageId: number | undefined, bot: string | undefined): boolean {
	const revision = page.revisions?.[0];
	return isValidLanguageTagPageId(page.pageid) && (page.pageid === savedPageId
		|| Boolean(bot && revision?.user === bot && revision?.content?.startsWith(languageTagReportMarker)));
}

const snapshotName = 'moegirl/language-tags.json';
const snapshotPath = `data/${snapshotName}`;
// Change this when detection behavior changes. Template/alias changes are detected separately.
const rulesVersion = '5-cjc-1.0.5';

export function languageTagRulesKey(rules: ReadonlyMap<string, string>): string {
	return createHash('sha256').update(JSON.stringify([rulesVersion, languageTagNamespaces, [...rules].toSorted(([a], [b]) => a.localeCompare(b))])).digest('hex');
}

export function getLanguageTagCutoff(previous: string | undefined, current: string, storedKey: string | undefined, key: string): number | undefined {
	const timestamp = Date.parse(previous ?? '');
	return timestamp <= Date.parse(current) && storedKey === key ? timestamp : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const findingLanguages = new Set(['en', 'ja', 'ko', 'vi', 'zh']);

function isFinding(value: unknown): value is Finding {
	if (!isRecord(value) || typeof value.language !== 'string' || !findingLanguages.has(value.language)) {
		return false;
	}
	return ['code', 'part'].every((key) => value[key] === undefined || typeof value[key] === 'string')
		&& ['template', 'reason', 'characters', 'snippet'].every((key) => typeof value[key] === 'string');
}

function hasValidSnapshotMetadata(value: Record<string, unknown>): boolean {
	const { rulesKey, scannedAt, reportPageId } = value;
	if (typeof rulesKey !== 'string') {
		return false;
	}
	if (scannedAt !== undefined && (typeof scannedAt !== 'string' || !Number.isFinite(Date.parse(scannedAt)))) {
		return false;
	}
	return reportPageId === undefined || isValidLanguageTagPageId(reportPageId);
}

function hasValidSnapshotFindings(value: unknown): boolean {
	if (!isRecord(value)) {
		return false;
	}
	return Object.entries(value).every(([id, entries]) => {
		const validId = /^[1-9]\d*$/u.test(id) && isValidLanguageTagPageId(Number(id));
		return validId && Array.isArray(entries) && entries.every(isFinding);
	});
}

export function parseLanguageTagSnapshot(content: string): StoredFindings {
	const value: unknown = JSON.parse(content);
	if (isRecord(value) && hasValidSnapshotMetadata(value)
		&& Array.isArray(value.scannedPageIds) && value.scannedPageIds.every(isValidLanguageTagPageId)
		&& hasValidSnapshotFindings(value.findings)) {
		return value as unknown as StoredFindings;
	}
	throw new Error(`无效的语言标记巡查数据：${snapshotPath}`);
}

export async function readLanguageTagSnapshot(read = readDataBytes): Promise<{ file?: RepoFile; data?: StoredFindings }> {
	let bytes: Buffer;
	try {
		bytes = await read(snapshotName);
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
			return {};
		}
		throw error;
	}
	const file = {
		content: bytes.toString('utf8'),
		sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),
	};
	try {
		return { file, data: parseLanguageTagSnapshot(file.content) };
	} catch {
		logger.warn(`巡查缓存 ${snapshotPath} 无效，改为全量读取；成功后重建缓存。`);
		return { file };
	}
}

export function mergeLanguageTagFindings(
	previous: StoredFindings | undefined,
	current: ReadonlyMap<number, LanguageTagPage>,
	scanned: LanguageTagReportPage[],
	restricted: ReadonlySet<number> = new Set(),
): LanguageTagReportPage[] {
	const rows = new Map<number, LanguageTagReportPage>();
	for (const [id, findings] of Object.entries(previous?.findings ?? {})) {
		const page = current.get(Number(id));
		if (page && !restricted.has(page.pageid) && findings.length) {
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

interface LanguageTagSnapshotInput {
	pages: LanguageTagReportPage[];
	rulesKey: string;
	scannedAt: string;
	scannedPageIds: Iterable<number>;
	restricted?: ReadonlySet<number>;
}

export async function saveLanguageTagSnapshot(
	file: RepoFile | undefined,
	{ pages, rulesKey, scannedAt, scannedPageIds, restricted = new Set() }: LanguageTagSnapshotInput,
): Promise<void> {
	const findings = Object.fromEntries(pages.toSorted((a, b) => a.pageid - b.pageid).map(({ pageid, findings }) => [pageid, findings]));
	const content = `${JSON.stringify({ rulesKey, scannedAt, scannedPageIds: [...scannedPageIds].filter((pageid) => !restricted.has(pageid)).sort((a, b) => a - b), findings })}\n`;
	if (content !== file?.content) {
		await putRepoFile(snapshotPath, {
			content,
			sha: file?.sha,
			message: 'auto: update Moegirl language tag findings',
		});
	} else if (await getRepoFileSha(snapshotPath) !== file.sha) {
		throw new Error(`巡查快照 ${snapshotPath} 已更新，请同步 main 后重试。`);
	}
}

export function needsLanguageTagScan(page: LanguageTagPage, cutoff: number | undefined, previouslyScanned: ReadonlySet<number>): boolean {
	const edited = Date.parse(page.revisions?.[0]?.timestamp ?? '');
	return cutoff === undefined || !previouslyScanned.has(page.pageid) || !Number.isFinite(edited) || edited >= cutoff;
}
