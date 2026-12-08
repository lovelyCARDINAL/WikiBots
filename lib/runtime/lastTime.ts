import process from 'node:process';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import logger, { c } from './logger.ts';

const timeBranch = { branch: 'time' };

export type CheckpointSite = 'moegirl' | 'qiuwen';

function getTimePath(type: string, site: CheckpointSite): string {
	return `${site}/${type}.${type === 'fix-anchor' ? 'json' : 'txt'}`;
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

async function fetchTimeData(type: string, site: CheckpointSite) {
	const timePath = getTimePath(type, site);
	const { content, sha } = await getRepoFile(timePath, timeBranch);
	if (type === 'fix-anchor') {
		return { times: parseTimeData(content, timePath), sha };
	}
	const timestamp = content.trim();
	if (!Number.isFinite(Date.parse(timestamp))) {
		throw new Error(`Invalid timestamp in ${timePath}`);
	}
	return { times: { [type]: timestamp }, sha };
}

async function getTimeData(type: string, site: CheckpointSite = 'moegirl', allowMissing = false): Promise<Record<string, string>> {
	try {
		const { times } = await fetchTimeData(type, site);
		if (!allowMissing && !Object.hasOwn(times, type)) {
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
	site: CheckpointSite = 'moegirl',
	updateRelated?: (times: Record<string, string>) => void,
): Promise<void> {
	const maxRetries = 5;
	const timePath = getTimePath(type, site);
	try {
		const nextTime = Date.parse(value);
		if (!Number.isFinite(nextTime)) {
			throw new Error(`Invalid new timestamp for ${type}`);
		}
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const { times, sha } = await fetchTimeData(type, site);
			const current = Object.hasOwn(times, type) ? times[type] : undefined;
			const timestamp = current && Date.parse(current) >= nextTime ? current : value;
			const obj = { ...times };
			updateRelated?.(obj);
			obj[type] = timestamp;
			if (Object.keys(obj).length === Object.keys(times).length
				&& Object.entries(obj).every(([key, val]) => Object.hasOwn(times, key) && times[key] === val)) {
				return;
			}
			const content = type === 'fix-anchor' ? `${JSON.stringify(obj, null, '\t')}\n` : `${timestamp}\n`;
			try {
				await putRepoFile(timePath, {
					...timeBranch,
					message: `auto: record last run time of ${type}`,
					content,
					sha,
				});
				logger.success(`Updated ${c.cyan(timePath)} (${c.yellowBright(type)} = ${c.greenBright(timestamp)})`);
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
