import process from 'node:process';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import logger, { c } from './logger.ts';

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

async function getTimeData(type?: string, timePath = DEFAULT_TIME_PATH): Promise<Record<string, string>> {
	try {
		const { times } = await fetchTimeData(timePath);
		if (type && !Object.hasOwn(times, type)) {
			throw new Error(`No last time data of ${type}!`);
		}
		return times;
	} catch (err) {
		console.error(err);
		process.exit(6);
	}
}

async function editTimeData(
	type: string,
	value: string,
	timePath = DEFAULT_TIME_PATH,
	updateRelated?: (times: Record<string, string>) => void,
): Promise<void> {
	const maxRetries = 5;
	try {
		const nextTime = Date.parse(value);
		if (!Number.isFinite(nextTime)) {
			throw new Error(`Invalid new timestamp for ${type}`);
		}
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const { times, sha } = await fetchTimeData(timePath);
			if (Object.hasOwn(times, type) && Date.parse(times[type]) >= nextTime) {
				return;
			}
			const obj = { ...times, [type]: value };
			updateRelated?.(obj);
			const content = `${JSON.stringify(obj, null, '\t')}\n`;
			try {
				await putRepoFile(timePath, {
					message: `auto: record last run time of ${type}`,
					content,
					sha,
				});
				logger.success(`Updated ${c.cyan(timePath)} (${c.yellowBright(type)} = ${c.greenBright(value)})`);
				return;
			} catch (err: unknown) {
				if (getHttpStatus(err) === 409 && attempt < maxRetries) {
					logger.warn(`Conflict updating ${timePath} (attempt ${attempt}/${maxRetries}), retrying...`);
					continue;
				}
				throw err;
			}
		}
	} catch (err) {
		logger.error(`Failed to update ${timePath}`, err);
		process.exit(1);
	}
}

export {
	getTimePath,
	getTimeData,
	editTimeData,
};

export default {
	getTimePath,
	getTimeData,
	editTimeData,
};
