import type { MediaWikiApi } from 'wiki-saikou';
import logger from '../common/logger.ts';
import config, { getWikiSiteLabel } from './config.ts';
import { BotMediaWikiApi } from './mediaWikiApi.ts';

type SiteKey = 'zh' | 'cm' | 'lb' | 'en' | 'ja' | 'meta';
type AccountKey = 'bot' | 'abot' | 'ibot' | 'main';

/**
 * Create a MediaWikiApi instance with the shared bot User-Agent and read retry policy.
 */
function createApi(site: SiteKey = 'zh'): MediaWikiApi {
	return new BotMediaWikiApi({
		baseURL: config[site].api,
		fexiosConfigs: {
			headers: { 'user-agent': site === 'meta' ? config.meta.useragent : config.useragent },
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

interface AccountCredentials {
	account?: string;
	name?: string;
	password?: string;
}

interface SiteConfig {
	api: string;
	bot?: AccountCredentials;
	abot?: AccountCredentials;
	ibot?: AccountCredentials;
	sbot?: AccountCredentials;
	main?: AccountCredentials;
}

/**
 * Create a MediaWikiApi instance and log in with a configured bot account.
 */
async function createAndLogin(
	site: SiteKey,
	accountKey: AccountKey,
	retry = 25,
): Promise<MediaWikiApi> {
	const siteConfig: SiteConfig = config[site];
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
