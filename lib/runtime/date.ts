export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

export type DateInput = string | number | Date;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Convert a date-like value into a UTC epoch timestamp in milliseconds.
 */
export const toTimestamp = (input: DateInput): number => {
	if (input instanceof Date) {
		return input.getTime();
	}
	return typeof input === 'number' ? new Date(input).getTime() : Date.parse(input);
};

/**
 * Format a timestamp in China Standard Time (UTC+08:00).
 */
export const formatCST = (input: DateInput, withSeconds = false): string => {
	const date = new Date(toTimestamp(input) + 8 * HOUR_MS);
	if (Number.isNaN(date.getTime())) {
		return 'Invalid date (CST)';
	}
	const year = date.getUTCFullYear();
	const ymd = `${year < 0 ? '-' : ''}${String(Math.abs(year)).padStart(4, '0')}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
	const time = `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}${withSeconds ? `:${pad2(date.getUTCSeconds())}` : ''}`;
	return `${ymd} ${time} (CST)`;
};

/**
 * Subtract local calendar days, retaining the time of day across offset changes.
 */
export const localDaysAgo = (days: number, now: DateInput = Date.now()): number => {
	const date = new Date(toTimestamp(now));
	return date.setDate(date.getDate() - days);
};

/**
 * Truncated whole local days elapsed between `since` and `now`.
 */
export const elapsedDays = (since: DateInput, now: DateInput = Date.now()): number => {
	const start = new Date(toTimestamp(since));
	const end = new Date(toTimestamp(now));
	const offsetDiff = (start.getTimezoneOffset() - end.getTimezoneOffset()) * MINUTE_MS;
	return Math.trunc((end.getTime() - start.getTime() + offsetDiff) / DAY_MS) + 0;
};

/**
 * Truncated whole minutes elapsed between `since` and `now`.
 */
export const elapsedMinutes = (since: DateInput, now: DateInput = Date.now()): number => Math.trunc((toTimestamp(now) - toTimestamp(since)) / MINUTE_MS) + 0;

/**
 * Whether `now` falls on Sunday in UTC.
 */
export const isUtcSunday = (now: DateInput = Date.now()): boolean => new Date(toTimestamp(now)).getUTCDay() === 0;

/**
 * Return the largest valid epoch timestamp in `dates`, or `null` if none are valid.
 */
export const maxTimestamp = (dates: Array<DateInput | false | null | undefined>): number | null => {
	let max: number | null = null;
	for (const d of dates) {
		if (d === null || d === undefined || d === false) {
			continue;
		}
		const ts = toTimestamp(d);
		if (Number.isFinite(ts) && (max === null || ts > max)) {
			max = ts;
		}
	}
	return max;
};
