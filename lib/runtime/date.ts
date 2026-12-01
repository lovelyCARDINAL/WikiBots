export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;
export const WEEK_MS = 7 * DAY_MS;

export type DateInput = string | number | Date;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Convert a date-like value into a UTC epoch timestamp in milliseconds.
 */
export const toTimestamp = (input: DateInput): number => {
	if (input instanceof Date) {
		return input.getTime();
	}
	return typeof input === 'number' ? input : Date.parse(input);
};

/**
 * Format a timestamp in China Standard Time (UTC+08:00).
 */
export const formatCST = (input: DateInput, withSeconds = false): string => {
	const ms = toTimestamp(input);
	if (!Number.isFinite(ms)) {
		throw new RangeError(`Invalid date input: ${String(input)}`);
	}
	const d = new Date(ms + 8 * HOUR_MS);
	const date = `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
	const time = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}${withSeconds ? `:${pad2(d.getUTCSeconds())}` : ''}`;
	return `${date} ${time} (CST)`;
};

/**
 * Truncated whole days elapsed between `since` and `now`.
 */
export const elapsedDays = (since: DateInput, now: DateInput = Date.now()): number => Math.trunc((toTimestamp(now) - toTimestamp(since)) / DAY_MS);

/**
 * Truncated whole minutes elapsed between `since` and `now`.
 */
export const elapsedMinutes = (since: DateInput, now: DateInput = Date.now()): number => Math.trunc((toTimestamp(now) - toTimestamp(since)) / MINUTE_MS);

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
		if (d === null || d === undefined || d === false || d === 0 || d === '') {
			continue;
		}
		const ts = toTimestamp(d);
		if (Number.isFinite(ts) && (max === null || ts > max)) {
			max = ts;
		}
	}
	return max;
};
