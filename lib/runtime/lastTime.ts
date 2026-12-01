import process from 'process';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import logger, { c } from './logger.ts';

const TIME_PATH = 'data/time.json';

function parseTimeData(raw: string): Record<string, string> {
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`Invalid timestamps in ${TIME_PATH}`);
	}
	const data: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
			throw new Error(`Invalid timestamp for ${key} in ${TIME_PATH}`);
		}
		data[key] = value;
	}
	return data;
}

async function fetchTimeData() {
	const { content, sha } = await getRepoFile(TIME_PATH);
	const times = parseTimeData(content);
	return { times, sha };
}

async function getTimeData(type?: string): Promise<Record<string, string>> {
	try {
		const { times } = await fetchTimeData();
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
): Promise<void> {
	const maxRetries = 5;
	try {
		const nextTime = Date.parse(value);
		if (!Number.isFinite(nextTime)) {
			throw new Error(`Invalid new timestamp for ${type}`);
		}
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const { times, sha } = await fetchTimeData();
			if (Object.hasOwn(times, type) && Date.parse(times[type]) >= nextTime) {
				return;
			}
			const obj = { ...times, [type]: value };
			const content = `${JSON.stringify(obj, null, '\t')}\n`;
			try {
				await putRepoFile(TIME_PATH, {
					message: `auto: record last run time of ${type}`,
					content,
					sha,
				});
				logger.success(`Updated ${c.cyan(TIME_PATH)} (${c.yellowBright(type)} = ${c.greenBright(value)})`);
				return;
			} catch (err: unknown) {
				if (getHttpStatus(err) === 409 && attempt < maxRetries) {
					logger.warn(`Conflict updating ${TIME_PATH} (attempt ${attempt}/${maxRetries}), retrying...`);
					continue;
				}
				throw err;
			}
		}
	} catch (err) {
		logger.error(`Failed to update ${TIME_PATH}`, err);
		process.exit(1);
	}
}

export {
	getTimeData,
	editTimeData,
};

export default {
	getTimeData,
	editTimeData,
};
