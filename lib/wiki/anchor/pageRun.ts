import process from 'node:process';
import { MediaWikiApiError } from 'wiki-saikou';
import { isFatalWikiAccessError } from '#lib/api/mediaWikiApi.ts';
import { isRestrictedPageRead, warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import { isPageProtectionError, warnPageProtection } from '#lib/api/retry.ts';
import logger from '#lib/runtime/logger.ts';
import { recordWriteFailure } from '#lib/runtime/wikiWriteSummary.ts';

const STALE_WRITE = new Set(['editconflict', 'articleexists', 'pagedeleted']);
const MISSING_TITLE = new Set(['missingtitle']);

function hasOnlyCodes(error: unknown, codes: ReadonlySet<string>): boolean {
	return MediaWikiApiError.is(error) && error.errors.length > 0 && error.errors.every(({ code }) => codes.has(code));
}

type PageOperation<T> = (retry: boolean) => Promise<T>;

export function createAnchorPageRun() {
	const controller = new AbortController();
	const { signal } = controller;
	const issues: Array<{ title: string; reason: string; skipped: boolean; protection?: unknown }> = [];
	return {
		signal,
		async attempt<T>(
			title: string,
			operation: PageOperation<T>,
			{ retryStaleWrite = true, onProtected }: { retryStaleWrite?: boolean; onProtected?: () => void } = {},
		): Promise<T | undefined> {
			if (signal.aborted) {
				return undefined;
			}
			try {
				try {
					return await operation(false);
				} catch (error) {
					if (!retryStaleWrite || !hasOnlyCodes(error, STALE_WRITE)) {
						throw error;
					}
					signal.throwIfAborted();
					// Replay the computation, not the old edit payload.
					return await operation(true);
				}
			} catch (error) {
				// Nested pools must all see the same original fatal error.
				signal.throwIfAborted();
				const reason = error instanceof Error ? error.message : String(error);
				if (isFatalWikiAccessError(error)) {
					issues.push({ title, skipped: false, reason });
					controller.abort(error);
					throw error;
				}
				const protectedPage = isPageProtectionError(error);
				const restrictedRead = isRestrictedPageRead(error);
				const skipped = protectedPage || restrictedRead || hasOnlyCodes(error, MISSING_TITLE);
				if (protectedPage) {
					onProtected?.();
				}
				issues.push({ title, skipped, reason, ...(protectedPage || restrictedRead) && { protection: error } });
				if (!skipped) {
					// Keep the previous incremental checkpoint if a temporary or unknown
					// failure could leave backlinks behind.
					process.exitCode = 1;
				}
				return undefined;
			}
		},
		report(): void {
			if (!issues.length) {
				return;
			}
			const skipped = issues.filter((issue) => issue.skipped).length;
			logger.warn(`锚点页面处理汇总：跳过 ${skipped} 项，失败 ${issues.length - skipped} 项。`);
			for (const issue of issues.sort((a, b) => a.title.localeCompare(b.title))) {
				if (warnPageProtection(issue.protection, issue.title) || warnRestrictedPageRead(issue.protection, issue.title)) {
					continue;
				}
				if (!issue.skipped) {
					recordWriteFailure(issue.title, issue.reason);
				}
				logger.warn(`[${issue.skipped ? '跳过' : '失败'}] ${issue.title}：${issue.reason}`);
			}
		},
	};
}

export type AnchorPageRun = ReturnType<typeof createAnchorPageRun>;
