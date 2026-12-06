import { Buffer } from 'node:buffer';
import { MediaWikiApiError } from 'wiki-saikou';
import { getHttpStatus, getRepoFileSha, putRepoFile } from '#lib/api/githubContents.ts';
import { warnPageProtection } from '#lib/api/retry.ts';
import config from '#lib/config/index.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';
import { REPORT_PAGEID, safePost, SIZE_LIMIT, zhapi, type CacheEntry } from './broken-file-links-client.ts';

const GH_OWNER = 'lovelyCARDINAL';
const GH_REPO = 'WikiBots';
const GH_PATH = 'data/brokenFiles.json';

export const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

export async function readBrokenFilesBaseline(): Promise<{ sha?: string } | undefined> {
	if (!config.ghaccess) {
		console.warn('WARN: 未配置 GitHub token，跳过数据提交');
		return undefined;
	}
	try {
		return { sha: await getRepoFileSha(GH_PATH, { owner: GH_OWNER, repo: GH_REPO }) };
	} catch (error) {
		if (getHttpStatus(error) !== 404) {
			throw error;
		}
		return {};
	}
}

export async function pushData(imgData: Record<string, CacheEntry>, baseline: { sha?: string }): Promise<void> {
	// This report is a full snapshot, not a merge. Do not rebase it onto a newer cache.
	await putRepoFile(GH_PATH, {
		owner: GH_OWNER,
		repo: GH_REPO,
		message: 'auto: update broken files data',
		content: JSON.stringify(imgData, null, '\t'),
		sha: baseline.sha,
	});
}

export async function getIndexTitle(): Promise<string> {
	const { data } = await safePost<{
		query?: { pages?: Record<string, { missing?: boolean; title: string }> };
	}>(zhapi, { prop: 'info', pageids: REPORT_PAGEID }, { label: 'indexinfo' });
	const page = Object.values(data?.query?.pages ?? {})[0];
	if (!page || page.missing) {
		throw new Error(`索引页 pageid=${REPORT_PAGEID} 不存在，请检查 REPORT_PAGEID`);
	}
	return page.title;
}

async function getBaseRevId({ title, pageid }: { title?: string; pageid?: string }): Promise<number | undefined> {
	const { data } = await safePost<{
		query?: { pages?: Record<string, { missing?: boolean; revisions?: Array<{ revid: number }> }> };
	}>(zhapi, {
		prop: 'revisions',
		rvprop: 'ids',
		rvlimit: '1',
		...pageid ? { pageids: pageid } : { titles: title },
	}, { label: 'pageinfo' });
	const page = Object.values(data?.query?.pages ?? {})[0];
	return page && !page.missing ? page.revisions?.[0]?.revid : undefined;
}

const GENERATED_TIME_LINE = /^\* 生成时间：[^\n]*$/m;

function normalizeReportText(content: string): string {
	return content.replaceAll('\r\n', '\n').replace(GENERATED_TIME_LINE, '* 生成时间：<normalized>').trimEnd();
}

async function reportMatches({ title, pageid, text }: { title?: string; pageid?: string; text: string }): Promise<boolean> {
	type Revision = { content?: string; slots?: { main?: { content?: string } } };
	const { data } = await safePost<{
		query?: { pages?: Record<string, { missing?: boolean; invalid?: boolean; revisions?: Revision[] }> };
	}>(zhapi, {
		prop: 'revisions',
		rvprop: 'content',
		rvslots: 'main',
		rvlimit: '1',
		...pageid ? { pageids: pageid } : { titles: title },
	}, { label: 'verify report edit' });
	const pages = Object.values(data?.query?.pages ?? {});
	const page = pages.length === 1 ? pages[0] : undefined;
	if (!page || page.missing || page.invalid) {
		return false;
	}
	const revision = page.revisions?.[0];
	const content = revision?.slots?.main?.content ?? revision?.content;
	return typeof content === 'string' && normalizeReportText(content) === normalizeReportText(text);
}

export async function editPage({ title, pageid, text, summary }: { title?: string; pageid?: string; text: string; summary: string }): Promise<boolean | undefined> {
	const label = title ?? `pageid=${pageid}`;
	const size = bytes(text);
	if (size > SIZE_LIMIT) {
		console.warn(`  ! ${label} 体积 ${size} 字节，已超出软上限 ${SIZE_LIMIT}`);
	}

	const baserevid = await getBaseRevId({ title, pageid });
	try {
		const { data } = await zhapi.postWithToken('csrf', {
			action: 'edit',
			...pageid ? { pageid } : { title },
			text,
			summary,
			bot: true,
			notminor: true,
			tags: 'Bot',
			watchlist: 'nochange',
			...baserevid && { baserevid },
			starttimestamp: Math.floor(Date.now() / 1000),
		});

		if (data?.edit?.result === 'Success') {
			console.log(`  ✓ ${label}（${size} 字节）→ revid ${data.edit.newrevid ?? ''}`);
			return true;
		}
		const reason = `编辑结果为 ${data?.edit?.result ?? '未知'}`;
		recordWriteFailure(label, reason);
		console.error(`  ✗ ${label} ${reason}`);
	} catch (error) {
		if (warnPageProtection(error, label)) {
			return undefined;
		}
		const code = MediaWikiApiError.is(error) ? error.code : undefined;
		if (code === 'editconflict') {
			// The first attempt may have succeeded before its response was lost.
			// Check the current text, without rebasing or issuing another edit.
			try {
				if (await reportMatches({ title, pageid, text })) {
					console.log(`  ✓ ${label} 当前内容与预期一致`);
					return true;
				}
			} catch (verificationError) {
				const message = verificationError instanceof Error ? verificationError.message : String(verificationError);
				console.warn(`  ! ${label} 编辑冲突，无法核实当前内容：${message}`);
				return false;
			}
			console.warn(`  ! ${label} 编辑冲突，当前内容与预期不一致，跳过写入`);
			return false;
		}
		const reason = error instanceof Error ? error.message : String(error);
		recordWriteFailure(label, reason);
		console.error(`  ✗ ${label} 编辑失败：${reason}`);
		if (code === 'contenttoobig') {
			console.error(`    实际 ${size} 字节。可调小 SIZE_LIMIT / GCM_LIMIT 压缩体积`);
		}
	}
	return false;
}
