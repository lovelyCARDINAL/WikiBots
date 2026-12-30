import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFile, writeFile } from 'node:fs/promises';
import process from 'node:process';
import { stripVTControlCharacters } from 'node:util';
import { hasPrivateWikiLogs } from './wikiLogPolicy.ts';

const sections = {
	created: '新建页面',
	deleted: '删除页面',
	protection: '页面保护跳过',
	failure: '最终写入失败',
	dependency: '未执行的后续步骤',
} as const;
type Section = keyof typeof sections;
type Summary = Record<Section, string[][]>;

export interface PageChangeReport {
	title: string;
	siteUrls: Readonly<Record<string, string>>;
}

const summaries = new AsyncLocalStorage<Summary>();
const MAX_SECTION_BYTES = 80 * 1024;
export const PROTECTION_WARNING_PREFIX = '[PROTECTED] ';

function singleLine(value: string): string {
	return stripVTControlCharacters(value).split(/[\r\n\u2028\u2029]+/u).join(' ').trim();
}

function codeSpan(value: string): string {
	return `\`${value.replaceAll('`', 'ˋ') || '未提供说明'}\``;
}

function pageChangeRow(fields: string[], report: PageChangeReport): string {
	const [site, title] = fields;
	const base = Object.hasOwn(report.siteUrls, site) ? report.siteUrls[site] : undefined;
	if (!base) {
		return fields.map(codeSpan).join(' · ');
	}
	const url = new URL('/index.php', base);
	url.searchParams.set('title', title.replaceAll(' ', '_'));
	const label = title.replaceAll(/[!-/:-@[-`{-~]/gu, (char) => `&#${char.charCodeAt(0)};`);
	return `${codeSpan(site)} · [${label}](<${url.href}>)`;
}

function record(section: Section, ...text: string[]): void {
	summaries.getStore()?.[section].push(hasPrivateWikiLogs() ? [] : text.map(singleLine));
}

export function recordPageChange(kind: 'created' | 'deleted', site: string, title: string): void {
	record(kind, site, title);
}

export function recordWriteFailure(target: string, reason: string): void {
	record('failure', target, reason);
}

export function warnWriteDependency(step: string, reason: string): void {
	record('dependency', step, reason);
	console.warn(hasPrivateWikiLogs() ? '必要步骤未执行。' : `${step}未执行：${reason}`);
}

/** The individual refusal remains a warning, but an incomplete task cannot succeed. */
export function markTaskIncomplete(step: string, reason: string): void {
	warnWriteDependency(step, reason);
	process.exitCode ||= 1;
}

export function logProtectedWrite(target: string, codes: string, reason: string): void {
	record('protection', target, codes, reason);
	console.warn(hasPrivateWikiLogs() ? `${PROTECTION_WARNING_PREFIX}跳过: 页面受保护` : `${PROTECTION_WARNING_PREFIX}${singleLine(target)} 跳过: 页面受保护（${codes}）: ${singleLine(reason)}`);
}

export function logProtectedRead(target: string, code: string, reason: string): void {
	record('protection', target, code, reason);
	console.warn(hasPrivateWikiLogs() ? `${PROTECTION_WARNING_PREFIX}跳过: 页面限制访问` : `${PROTECTION_WARNING_PREFIX}${singleLine(target)} 跳过: 页面限制访问（${code}）: ${singleLine(reason)}`);
}

function isPageChangeSection(kind: Section): boolean {
	return kind === 'created' || kind === 'deleted';
}

function appendSectionRows(lines: string[], kind: Section, rows: string[][], pageChanges?: PageChangeReport): void {
	const pageChange = isPageChangeSection(kind);
	let bytes = 0;
	for (const [i, fields] of rows.entries()) {
		const row = `- ${pageChange && pageChanges ? pageChangeRow(fields, pageChanges) : fields.map(codeSpan).join(' · ')}\n`;
		bytes += Buffer.byteLength(row);
		if (bytes > MAX_SECTION_BYTES) {
			const more = pageChange ? '未在汇总列出' : '见运行日志';
			lines.push(`\n另有 ${rows.length - i} 条，${more}。\n`);
			break;
		}
		lines.push(row);
	}
}

function renderSummary(entries: Summary, pageChanges?: PageChangeReport): string {
	const lines: string[] = pageChanges ? [`\n## ${pageChanges.title}\n`] : [];
	for (const [kind, rows] of Object.entries(entries) as Array<[Section, string[][]]>) {
		const pageChange = isPageChangeSection(kind);
		if (!rows.length && !(pageChange && pageChanges)) {
			continue;
		}
		lines.push(`\n### ${sections[kind]}（${rows.length} ${pageChange ? '页' : '次'}）\n\n`);
		if (!rows.length) {
			lines.push('无。\n');
		} else if (!hasPrivateWikiLogs()) {
			appendSectionRows(lines, kind, rows, pageChanges);
		}
	}
	return lines.join('');
}

async function writeSummary(entries: Summary, pageChanges?: PageChangeReport): Promise<void> {
	const path = process.env.GITHUB_STEP_SUMMARY;
	const reportPath = pageChanges ? process.env.ACTIONS_REPORT : undefined;
	if (!path && !reportPath) {
		return;
	}
	const markdown = renderSummary(entries, pageChanges);
	if (path && markdown) {
		try {
			await appendFile(path, markdown);
		} catch {
			console.warn('无法写入 Actions 页面写入汇总，请查看运行日志。');
		}
	}
	if (reportPath && markdown) {
		try {
			await writeFile(reportPath, markdown);
		} catch {
			console.warn('无法写入供下载的页面变更报告。');
		}
	}
}

export async function withWikiWriteSummary<T>(fn: () => T | Promise<T>, pageChanges?: PageChangeReport): Promise<T> {
	const entries: Summary = { created: [], deleted: [], protection: [], failure: [], dependency: [] };
	try {
		return await summaries.run(entries, fn);
	} finally {
		await writeSummary(entries, pageChanges);
	}
}
