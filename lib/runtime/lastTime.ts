import process from 'node:process';
import { getHttpStatus, getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import logger, { c } from './logger.ts';
import { hasPrivateWikiLogs, privateWikiError } from './wikiLogPolicy.ts';

const timeBranch = { branch: 'time' };

export type CheckpointSite = 'moegirl' | 'qiuwen';

function getTimePath(type: string, site: CheckpointSite): string {
	return `${site}/${type}.txt`;
}

async function fetchTimeData(type: string, site: CheckpointSite) {
	const timePath = getTimePath(type, site);
	const { content, sha } = await getRepoFile(timePath, timeBranch);
	const timestamp = content.trim();
	if (!Number.isFinite(Date.parse(timestamp))) {
		throw new Error(`Invalid timestamp in ${timePath}`);
	}
	return { timestamp, sha };
}

async function getTimeData(type: string, site: CheckpointSite = 'moegirl'): Promise<Record<string, string>> {
	try {
		const { timestamp } = await fetchTimeData(type, site);
		return { [type]: timestamp };
	} catch (err) {
		console.error(hasPrivateWikiLogs() ? privateWikiError(err) : err);
		process.exit(6);
	}
}

async function editTimeData(type: string, value: string, site: CheckpointSite = 'moegirl'): Promise<void> {
	const maxRetries = 5;
	const timePath = getTimePath(type, site);
	try {
		const nextTime = Date.parse(value);
		if (!Number.isFinite(nextTime)) {
			throw new Error(`Invalid new timestamp for ${type}`);
		}
		for (let attempt = 1; attempt <= maxRetries; attempt++) {
			const { timestamp: current, sha } = await fetchTimeData(type, site);
			if (Date.parse(current) >= nextTime) {
				return;
			}
			try {
				await putRepoFile(timePath, {
					...timeBranch,
					message: `auto: record last run time of ${type}`,
					content: `${value}\n`,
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
		logger.error(`Failed to update ${timePath}`, hasPrivateWikiLogs() ? privateWikiError(err) : err);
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
