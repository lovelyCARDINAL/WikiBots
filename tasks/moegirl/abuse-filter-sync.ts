import type { MediaWikiApi } from 'wiki-saikou';
import clientLogin from '#lib/api/clientLogin.ts';
import { createApi } from '#lib/api/createApi.ts';
import config from '#lib/config/index.ts';
import { elapsedDays } from '#lib/runtime/date.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import type { MwQueryResponse } from '#lib/types/mediawiki.d.ts';
import { normalizeFilterRules, syncAbuseFilterRules } from './lib/abuse-filter.ts';

const SITE_LIST = ['en', 'ja', 'lb'] as const;

interface AbuseFilterEntry {
	id: number;
	pattern: string;
	lastedittime: string;
}

const zhapi = createApi('zh');

async function getAbuseFilter(api: MediaWikiApi): Promise<AbuseFilterEntry[]> {
	const { data: { query: { abusefilters } } } = await api.post<MwQueryResponse<{ abusefilters: AbuseFilterEntry[] }>>({
		list: 'abusefilters',
		abflimit: 'max',
		abfprop: 'id|pattern|lastedittime',
	}, {
		retry: 50,
		onRetry: () => {},
	});
	return abusefilters;
}

async function synchronize(): Promise<void> {
	await clientLogin(zhapi, config.moegirl.sites.zh.abot.account, config.moegirl.password);

	const setData = await (async () => {
		const { data: { query: { pages: [{ revisions: [{ content }] }] } } } = await zhapi.post<MwQueryResponse<{ pages: Array<{ revisions: Array<{ content: string }> }> }>>({
			prop: 'revisions',
			titles: 'User:星海子/BotConfig/abuseFilter.json',
			rvprop: 'content',
		}, {
			retry: 20,
			onRetry: () => {},
		});
		return JSON.parse(content) as Record<string, Record<string, number>>;
	})();
	
	const zhData = await (async () => {
		const ids = Object.keys(setData);
		const data = await getAbuseFilter(zhapi);
		const result: Record<string, { pattern: string; lastedittime: string }> = {};
		data.map(({ id, pattern, lastedittime }) => {
			if (ids.includes(String(id))) {
				if (elapsedDays(lastedittime) < 31) {
					result[id] = {
						pattern,
						lastedittime,
					};
				} else {
					delete setData[String(id)];
				}
			}
		});
		return result;
	})();

	if(!Object.keys(setData).length) {
		console.log('No abuse filter need to update.');
		return;
	}

	let failedSites = 0;
	let failedFilters = 0;
	await Promise.all(SITE_LIST.map(async (site) => {
		try {
			const api = createApi(site);
			await clientLogin(api, config.moegirl.sites[site].abot.account, config.moegirl.password);

			const ids = new Set(
				Object.entries(setData)
					.filter(([, data]) => Object.hasOwn(data, site))
					.map(([, data]) => data[site]),
			);
			
			const data = await (async () => {
				const origin = await getAbuseFilter(api);
				const result: Array<{ id: number; current: string; desired: string }> = [];
				const idToKeyMap = new Map(Object.entries(setData).map(([key, value]) => [value[site], key]));

				for (const { id, pattern, lastedittime } of origin) {
					if (!ids.has(id)) {
						continue;
					}
					const source = zhData[idToKeyMap.get(id) ?? ''];
					const targetTimestamp = Date.parse(lastedittime);
					if (!source || !Number.isFinite(targetTimestamp) || targetTimestamp > Date.parse(source.lastedittime) || normalizeFilterRules(pattern) === normalizeFilterRules(source.pattern)) {
						console.log(`Don't need to update ${site} abuse filter ${id}.`);
						continue;
					}
					result.push({ id, current: pattern, desired: source.pattern });
				}
				return result;
			})();

			const failures = await syncAbuseFilterRules(api, site, data);
			failedFilters += failures;
		} catch {
			// Avoid outputting detailed rules for filters.
			console.error(`Error: ${site} abuse filter update failed!`);
			failedSites++;
		}
	}));
	if (failedSites || failedFilters) {
		console.log(`Abuse filter synchronization encountered ${failedSites} site error(s) and ${failedFilters} filter error(s).`);
	}

}

await runTask('AbuseFilter/global', async () => {
	try {
		await synchronize();
	} catch {
		throw new Error('Unable to read the source abuse-filter configuration or rules');
	}
});
