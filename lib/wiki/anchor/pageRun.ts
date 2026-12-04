import process from 'node:process';
import { MediaWikiApiError } from 'wiki-saikou';
import { isGlobalReadDenied, RateLimitBudgetExceededError } from '#lib/api/mediaWikiApi.ts';
import logger from '#lib/runtime/logger.ts';

const STALE_WRITE = new Set(['editconflict', 'articleexists', 'pagedeleted']);
const PROTECTED_WRITE = new Set(['protectedpage', 'cascadeprotected', 'protectednamespace', 'titleprotected']);
const SKIPPABLE_WRITE = new Set([...PROTECTED_WRITE, 'missingtitle']);

function hasOnlyCodes(error: unknown, codes: ReadonlySet<string>): boolean {
	return MediaWikiApiError.is(error) && error.errors.length > 0 && error.errors.every(({ code }) => codes.has(code));
}

type PageOperation<T> = (retry: boolean) => Promise<T>;

export function createAnchorPageRun() {
	const controller = new AbortController();
	const { signal } = controller;
	const issues: Array<{ title: string; reason: string; skipped: boolean }> = [];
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
				if (isGlobalReadDenied(error) || error instanceof RateLimitBudgetExceededError) {
					issues.push({ title, skipped: false, reason });
					controller.abort(error);
					throw error;
				}
				const skipped = hasOnlyCodes(error, SKIPPABLE_WRITE);
				if (hasOnlyCodes(error, PROTECTED_WRITE)) {
					onProtected?.();
				}
				issues.push({ title, skipped, reason });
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
				logger.warn(`[${issue.skipped ? '跳过' : '失败'}] ${issue.title}：${issue.reason}`);
			}
		},
	};
}

export type AnchorPageRun = ReturnType<typeof createAnchorPageRun>;
