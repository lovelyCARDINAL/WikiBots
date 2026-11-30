import { performance } from 'perf_hooks';
import process from 'process';
import logger from './logger.ts';

/**
 * Run a bot entry task with unified colored start/end/fail banners, duration tracking,
 * and top-level error handling.
 */
export async function runTask(name: string, fn: () => Promise<void> | void): Promise<void> {
	const startedAt = performance.now();
	logger.start(name);
	try {
		await fn();
	} catch (error) {
		logger.error(`Unhandled error in ${name}:`, error);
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
