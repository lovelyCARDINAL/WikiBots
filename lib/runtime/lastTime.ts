import process from 'node:process';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import logger, { c } from './logger.ts';
import readData from './readData.ts';

const DEFAULT_TIME_PATH = 'data/time-moegirl.json';

function getTimePath(site: 'moegirl' | 'qiuwen' = 'moegirl'): string {
	return `data/time-${site}.json`;
}

function parseTimeData(raw: string, timePath: string): Record<string, string> {
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`Invalid timestamps in ${timePath}`);
	}
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
			throw new Error(`Invalid timestamp for ${key} in ${timePath}`);
		}
	}
	return parsed as Record<string, string>;
}

async function fetchTimeData(timePath: string) {
	const { content, sha } = await getRepoFile(timePath);
	const times = parseTimeData(content, timePath);
	return { times, sha };
}

async function getLocalTimeData(site: 'moegirl' | 'qiuwen'): Promise<Record<string, string>> {
	return parseTimeData(await readData(`time-${site}.json`), getTimePath(site));
}

async function getTimeData(type?: string, timePath = DEFAULT_TIME_PATH, allowMissing = false, throwOnError = false): Promise<Record<string, string>> {
	try {
		const { times } = await fetchTimeData(timePath);
		if (type && !Object.hasOwn(times, type)) {
			throw new Error(`No last time data of ${type}!`);
		}
		return times;
	} catch (err) {
		if (allowMissing && !type && getHttpStatus(err) === 404) {
			return {};
		}
		if (throwOnError) {
			throw err;
		}
		console.error(err);
		process.exit(6);
	}
}

async function editTimeData(
	type: string,
	value: string,
	timePath = DEFAULT_TIME_PATH,
	updateRelated?: (times: Record<string, string>) => void,
	allowMissing = false,
	throwOnError = false,
): Promise<void> {
	const maxRetries = 5;
	try {
		const nextTime = Date.parse(value);
		if (!Number.isFinite(nextTime)) {
			throw new Error(`Invalid new timestamp for ${type}`);
		}
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const { times, sha } = await fetchTimeData(timePath).catch((err: unknown) => {
				if (allowMissing && getHttpStatus(err) === 404) {
					return { times: {} as Record<string, string>, sha: undefined };
				}
				throw err;
			});
			const current = Object.hasOwn(times, type) ? times[type] : undefined;
			const timestamp = current && Date.parse(current) >= nextTime ? current : value;
			const obj = { ...times };
			updateRelated?.(obj);
			obj[type] = timestamp;
			if (Object.keys(obj).length === Object.keys(times).length
				&& Object.entries(obj).every(([key, val]) => Object.hasOwn(times, key) && times[key] === val)) {
				return;
			}
			const content = `${JSON.stringify(obj, null, '\t')}\n`;
			try {
				await putRepoFile(timePath, {
					message: `auto: record last run time of ${type}`,
					content,
					sha,
				});
				logger.success(`Updated ${c.cyan(timePath)} (${c.yellowBright(type)} = ${c.greenBright(timestamp)})`);
				return;
			} catch (err: unknown) {
				if ((getHttpStatus(err) === 409 || !sha && getHttpStatus(err) === 422) && attempt < maxRetries) {
					logger.warn(`Conflict updating ${timePath} (attempt ${attempt}/${maxRetries}), retrying...`);
					continue;
				}
				throw err;
			}
		}
	} catch (err) {
		if (throwOnError) {
			throw err;
		}
		logger.error(`Failed to update ${timePath}`, err);
		process.exit(1);
	}
}

export {
	getTimePath,
	getTimeData,
	getLocalTimeData,
	editTimeData,
};

export default {
	getTimePath,
	getTimeData,
	editTimeData,
};
