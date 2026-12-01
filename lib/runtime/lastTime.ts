import { Buffer } from 'buffer';
import process from 'process';
import { Octokit } from '@octokit/core';
import { load, dump } from 'js-yaml';
import config from '#lib/config/index.ts';
import logger, { c } from './logger.ts';

const octokit = new Octokit({
	auth: config.ghaccess || undefined,
});

const [owner, repo] = (process.env.GITHUB_REPOSITORY || 'lovelyCARDINAL/WikiBots').split('/');
const TIME_PATH = 'data/time.yaml';

function parseTimeData(raw: string): Record<string, string> {
	const parsed: unknown = load(raw);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error(`Invalid timestamps in ${TIME_PATH}`);
	}
	const data: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		const timestamp = value instanceof Date ? value.toISOString() : value;
		if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp))) {
			throw new Error(`Invalid timestamp for ${key} in ${TIME_PATH}`);
		}
		data[key] = timestamp;
	}
	return data;
}

async function fetchTimeData() {
	const { data: file } = await octokit.request('GET /repos/{owner}/{repo}/contents/{path}', {
		owner,
		repo,
		path: TIME_PATH,
	});
	if (Array.isArray(file) || file.type !== 'file' || !file.content || !file.sha || file.encoding !== 'base64') {
		throw new Error(`Unexpected GitHub response for ${TIME_PATH}`);
	}
	const times = parseTimeData(Buffer.from(file.content, 'base64').toString('utf8'));
	return { times, sha: file.sha };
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
			const content = dump(obj);
			try {
				await octokit.request('PUT /repos/{owner}/{repo}/contents/{path}', {
					owner,
					repo,
					path: TIME_PATH,
					message: `auto: record last run time of ${type}`,
					content: Buffer.from(content, 'utf-8').toString('base64'),
					sha,
				});
				logger.success(`Updated ${c.cyan(TIME_PATH)} (${c.yellowBright(type)} = ${c.greenBright(value)})`);
				return;
			} catch (err: unknown) {
				const status = (err as { status?: number } | undefined)?.status;
				if (status === 409 && attempt < maxRetries) {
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
