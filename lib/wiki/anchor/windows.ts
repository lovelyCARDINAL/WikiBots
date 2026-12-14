import { performance } from 'node:perf_hooks';
import process from 'node:process';
import type { MediaWikiApi } from 'wiki-saikou';
import { READ_MAX_ATTEMPTS } from '#lib/api/mediaWikiApi.ts';
import paginate from '#lib/api/paginate.ts';
import { markTaskIncomplete, warnWriteDependency } from '#lib/runtime/wikiWriteSummary.ts';

const MINUTE = 60_000;
const WINDOW_MS = 6 * 60 * MINUTE;
const CHECKPOINT_INTERVAL_MS = 150 * MINUTE;
const WORK_BUDGET_MS = 320 * MINUTE;

interface RecentChange {
	title?: string;
	timestamp?: string;
}

type RecentChangesQuery = { query?: { recentchanges?: RecentChange[] } };

function readChanges(data: RecentChangesQuery | undefined): RecentChange[] {
	const changes = data?.query?.recentchanges;
	if (!Array.isArray(changes)) {
		throw new Error('Missing recent changes results for the anchor scan');
	}
	return changes;
}

async function oldestRecentChange(api: MediaWikiApi): Promise<number | undefined> {
	const { data } = await api.post<RecentChangesQuery>({
		list: 'recentchanges',
		rcdir: 'newer',
		rcprop: 'timestamp',
		rclimit: 1,
	}, { retry: READ_MAX_ATTEMPTS });
	const [change] = readChanges(data);
	if (!change) {
		return undefined;
	}
	const timestamp = Date.parse(change.timestamp ?? '');
	if (!Number.isFinite(timestamp)) {
		throw new Error('Invalid oldest recent change timestamp for the anchor scan');
	}
	return timestamp;
}

/** Half-open range so edits sharing the boundary second are all picked up by the next window. */
async function windowTargets(
	api: MediaWikiApi,
	from: number,
	to: number,
	include: (title: string) => string | undefined,
	canStart: () => boolean,
): Promise<Set<string> | undefined> {
	const titles = new Set<string>();
	for await (const data of paginate<RecentChangesQuery>(api, {
		list: 'recentchanges',
		rctype: 'edit',
		rcshow: '!bot',
		rcprop: 'title|timestamp',
		rcdir: 'newer',
		rcstart: new Date(from).toISOString(),
		rcend: new Date(to).toISOString(),
		rclimit: 'max',
	})) {
		for (const { title, timestamp } of readChanges(data)) {
			const time = Date.parse(timestamp ?? '');
			if (!title || !Number.isFinite(time)) {
				throw new Error('A recent change has no title or timestamp for the anchor scan');
			}
			if (time >= from && time < to) {
				const included = include(title);
				if (included) {
					titles.add(included);
				}
			}
		}
		if (data.continue && !canStart()) {
			return undefined;
		}
	}
	return titles;
}

type ScanWindow = (from: number, to: number, canStart: () => boolean) => Promise<boolean>;

interface AnchorWindowResult {
	caughtUp: boolean;
	canStartWork: () => boolean;
	shouldContinue: boolean;
}

async function runAnchorWindows({
	start, end, scan, save, finalSegment = false,
	clock = () => performance.now(),
}: {
	start: number;
	end: number;
	scan: ScanWindow;
	save: (checkpoint: number) => Promise<void>;
	finalSegment?: boolean;
	clock?: () => number;
}): Promise<AnchorWindowResult> {
	const deadline = finalSegment ? Infinity : clock() + WORK_BUDGET_MS;
	let completed = start;
	let queued = start;
	let writes = Promise.resolve();
	let writeFailed = false;

	function flush(): void {
		const checkpoint = completed;
		if (checkpoint === queued || writeFailed) {
			return;
		}
		queued = checkpoint;
		writes = writes.then(() => save(checkpoint));
		// Observe timer-triggered failures immediately; the final await still rejects.
		void writes.catch(() => {
			writeFailed = true;
		});
	}

	const canStart = (): boolean => !writeFailed && clock() < deadline;
	const timer = setInterval(flush, CHECKPOINT_INTERVAL_MS);
	try {
		while (completed < end && canStart()) {
			const to = Math.min(completed + WINDOW_MS, end);
			if (!await scan(completed, to, canStart)) {
				break;
			}
			// The timer only reads completed; this loop is its sole writer.
			// eslint-disable-next-line require-atomic-updates
			completed = to;
		}
	} finally {
		clearInterval(timer);
		flush();
		await writes;
	}
	return {
		caughtUp: completed >= end,
		canStartWork: canStart,
		// All checkpoint writes have settled successfully before this decision.
		shouldContinue: completed > start && completed < end && clock() >= deadline,
	};
}

/** Only hand off an unfinished scan after a checkpoint has been durably advanced. */
async function finishIncompleteAnchorScan(shouldContinue: boolean, emit?: () => Promise<void>): Promise<void> {
	const step = '清理讨论页锚点提示';
	const reason = '仍有未完成的扫描区间，已完成区间的进度已保存；下次从断点续跑。';
	if (shouldContinue && !process.exitCode && emit) {
		await emit();
		warnWriteDependency(step, reason);
	} else {
		markTaskIncomplete(step, reason);
	}
}

export { finishIncompleteAnchorScan, oldestRecentChange, runAnchorWindows, windowTargets };
