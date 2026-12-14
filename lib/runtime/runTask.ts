import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { warnRestrictedPageRead } from '#lib/api/pageReadProtection.ts';
import logger from './logger.ts';
import { hasPrivateWikiLogs, privateWikiError, withPrivateWikiLogs } from './wikiLogPolicy.ts';
import { markTaskIncomplete, withWikiWriteSummary } from './wikiWriteSummary.ts';

async function executeTask(name: string, fn: () => Promise<void> | void): Promise<void> {
	const startedAt = performance.now();
	logger.start(name);
	try {
		await withWikiWriteSummary(async () => {
			try {
				await fn();
			} catch (error) {
				if (!warnRestrictedPageRead(error, name)) {
					throw error;
				}
				markTaskIncomplete(name, '必要页面无法读取，跳过剩余步骤。');
			}
		});
	} catch (error) {
		const detail = hasPrivateWikiLogs() ? privateWikiError(error) : error instanceof Error ? error.message : 'A non-Error value was thrown';
		logger.error(`Unhandled error in ${name}:`, detail);
		process.exitCode = 1;
		logger.fail(name, performance.now() - startedAt);
		return;
	}
	const elapsed = performance.now() - startedAt;
	if (process.exitCode !== undefined && process.exitCode !== 0) {
		logger.fail(name, elapsed);
	} else {
		logger.end(name, elapsed);
	}
}

/**
 * Run a bot entry task with unified colored start/end/fail banners, duration tracking,
 * and top-level error handling.
 */
export function runTask(
	name: string,
	fn: () => Promise<void> | void,
	{ privateLogs = false }: { privateLogs?: boolean } = {},
): Promise<void> {
	return privateLogs ? withPrivateWikiLogs(() => executeTask(name, fn)) : executeTask(name, fn);
}

export default runTask;
