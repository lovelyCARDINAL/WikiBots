/**
 * Run async mapper over items with a bounded concurrency pool.
 */
async function mapLimit<T, R>(
	items: T[],
	limit: number,
	fn: (item: T, index: number) => Promise<R> | R,
): Promise<R[]> {
	const safeLimit = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
	const results = new Array<R>(items.length);
	let cursor = 0;
	let failure: { error: unknown } | undefined;
	const worker = async (): Promise<void> => {
		while (!failure && cursor < items.length) {
			const index = cursor++;
			try {
				results[index] = await fn(items[index], index);
			} catch (error) {
				failure ??= { error };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(safeLimit, items.length) }, worker));
	if (failure) {
		throw failure.error;
	}
	return results;
}

export default mapLimit;
