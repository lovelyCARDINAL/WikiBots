import process from 'node:process';
import clientLogin from '#lib/api/clientLogin.ts';
import { createApi } from '#lib/api/createApi.ts';
import config from '#lib/config/index.ts';
import { DAY_MS } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import { getAbuseFilterDetails, normalizeFilterRules, submitAbuseFilterForm } from './lib/abuse-filter.ts';

const api = createApi('zh');

async function getAbuseFilter(id: number) {
	const { data: { query: { abusefilters } } } = await api.post<MwQueryResponse<{
		abusefilters: Array<{ pattern: string; lastedittime: string }>;
	}>>({
		list: 'abusefilters',
		abfstartid: id,
		abfendid: id,
		abflimit: 'max',
		abfprop: 'pattern|lastedittime',
	}, {
		retry: 15,
		onRetry: () => {},
	});
	return abusefilters[0];
}

async function updateFilter(): Promise<void> {
	await clientLogin(api, config.moegirl.sites.zh.abot.account, config.moegirl.password);

	const { pattern: af70, lastedittime: time70 } = await getAbuseFilter(70);
	const sourceTimestamp = Date.parse(time70);
	if (!Number.isFinite(sourceTimestamp)) {
		throw new Error('Invalid last edit timestamp for AbuseFilter 70');
	}
	if (sourceTimestamp < Date.now() - 7 * DAY_MS) {
		console.log('AbuseFilter 70 is not updated in 7 day.');
		return;
	}

	const { pattern: af18, lastedittime: time18 } = await getAbuseFilter(18);
	const targetTimestamp = Date.parse(time18);
	if (!Number.isFinite(targetTimestamp)) {
		throw new Error('Invalid last edit timestamp for AbuseFilter 18');
	}
	if (targetTimestamp > sourceTimestamp) {
		console.log('AbuseFilter 18 is updated after AbuseFilter 70.');
		return;
	}
	
	const targetMarker = /\/\*\s*下方内容由机器人同步自滥用过滤器70\s*\*\//.exec(af18);
	const sourceMarker = /\/\*\s*下方内容会被机器人同步到滥用过滤器18\s*\*\//.exec(af70);
	if (!targetMarker || !sourceMarker) {
		throw new Error('Missing expected synchronization marker in AbuseFilter 18 or 70');
	}
	const pattern = af18.slice(0, targetMarker.index + targetMarker[0].length)
		+ af70.slice(sourceMarker.index + sourceMarker[0].length);
	if (normalizeFilterRules(pattern) === normalizeFilterRules(af18)) {
		console.log('AbuseFilter 18 is already up to date.');
		return;
	}
	const { formSnippet, action } = await getAbuseFilterDetails(api, 18);
	if (normalizeFilterRules(formSnippet.wpFilterRules) !== normalizeFilterRules(af18)) {
		throw new Error('AbuseFilter 18 changed during synchronization');
	}
	formSnippet.wpFilterRules = pattern;

	try {
		await submitAbuseFilterForm(api, 18, action, formSnippet);
	} catch {
		console.error('Failed to update AbuseFilter 18!');
		process.exitCode = 1;
	}

}

await runTask('AbuseFilter/update', async () => {
	try {
		await updateFilter();
	} catch {
		throw new Error('AbuseFilter 70 → 18 update failed before submission');
	}
});
