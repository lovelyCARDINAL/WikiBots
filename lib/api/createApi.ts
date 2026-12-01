import type { MediaWikiApi } from 'wiki-saikou';
import {
	getWikiSiteLabel,
	resolveSiteConfig,
	type AccountKey,
	type SiteConfig,
	type SiteKey,
} from '#lib/config/index.ts';
import logger from '#lib/runtime/logger.ts';
import { BotMediaWikiApi } from './mediaWikiApi.ts';

/**
 * Create a MediaWikiApi instance with the resolved site User-Agent, headers, and read retry policy.
 */
function createApi(site: SiteKey = 'zh'): MediaWikiApi {
	const resolved = resolveSiteConfig(site);
	return new BotMediaWikiApi({
		baseURL: resolved.api,
		fexiosConfigs: {
			headers: {
				...resolved.headers,
				'user-agent': resolved.useragent,
			},
		},
	});
}

async function loginWithBotPassword(
	api: MediaWikiApi,
	username: string,
	password: string,
	retry = 25,
	site = getWikiSiteLabel(api.baseURL),
): Promise<void> {
	try {
		const result = await api.login(username, password, undefined, { retry, noCache: true });
		logger.success(`[${site}] 登录成功`, result);
	} catch (error) {
		logger.error(`[${site}] 登录失败`, error instanceof Error ? error.message : String(error));
		throw error;
	}
}

/**
 * Create a MediaWikiApi instance and log in with a configured bot account.
 */
async function createAndLogin(
	site: SiteKey,
	accountKey: AccountKey,
	retry = 25,
): Promise<MediaWikiApi> {
	const siteConfig: SiteConfig = resolveSiteConfig(site);
	const account = siteConfig[accountKey];
	if (!account?.name || !account?.password) {
		throw new Error(`[${site}] Missing credentials for ${accountKey}`);
	}
	const api = createApi(site);
	await loginWithBotPassword(api, account.name, account.password, retry);
	return api;
}

export {
	createApi,
	createAndLogin,
	loginWithBotPassword,
};

export type { SiteKey, AccountKey };
export default createApi;
