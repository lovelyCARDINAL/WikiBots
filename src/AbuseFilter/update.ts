import process from 'process';
import moment from 'moment';
import type { MwQueryResponse } from '../types/mediawiki.d.ts';
import clientLogin from '../utils/core/clientLogin.ts';
import config from '../utils/core/config.ts';
import { createApi } from '../utils/core/createApi.ts';
import { getAbuseFilterDetails, normalizeFilterRules, submitAbuseFilterForm } from '../utils/wiki/abuseFilter.ts';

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
	});
	return abusefilters[0];
}

(async () => {
	console.log(`Start time: ${new Date().toISOString()}`);

	await clientLogin(api, config.zh.abot.account, config.password);

	const { pattern: af70, lastedittime: time70 } = await getAbuseFilter(70);
	if (moment(time70).isBefore(moment().subtract(7, 'days'))) {
		console.log('AbuseFilter 70 is not updated in 7 day.');
		return;
	}

	const { pattern: af18, lastedittime: time18 } = await getAbuseFilter(18);
	if (moment(time18).isAfter(moment(time70))) {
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
		await submitAbuseFilterForm(api, action, formSnippet, 'AbuseFilter 18');
	} catch (error) {
		console.error('Failed to update AbuseFilter 18!');
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}

	console.log(`End time: ${new Date().toISOString()}`);
})();
