import { performance } from 'node:perf_hooks';
import process from 'node:process';
import logger from './logger.ts';
import { withWikiWriteSummary } from './wikiWriteSummary.ts';

/**
 * Run a bot entry task with unified colored start/end/fail banners, duration tracking,
 * and top-level error handling.
 */
export async function runTask(name: string, fn: () => Promise<void> | void): Promise<void> {
	const startedAt = performance.now();
	logger.start(name);
	try {
		await withWikiWriteSummary(fn);
	} catch (error) {
		const detail = error instanceof Error ? error.message : 'A non-Error value was thrown';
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

export default runTask;
