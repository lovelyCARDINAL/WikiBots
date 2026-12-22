import type { MediaWikiApi } from 'wiki-saikou';
import config, {
	getWikiSiteLabel,
	resolveSiteConfig,
	type AccountKey,
	type SiteConfig,
	type SiteKey,
} from '#lib/config/index.ts';
import logger from '#lib/runtime/logger.ts';
import { BotMediaWikiApi, WRITE_MAX_ATTEMPTS, createRequestPacer, describeLoginFailure, type RequestPacer } from './mediaWikiApi.ts';

const sitePacers = new Map<SiteKey, RequestPacer>();

function getMinRequestIntervalMs(site: SiteKey): number {
	return site === 'qiuwen' ? 2_000 : 50;
}

function getSitePacer(site: SiteKey): RequestPacer {
	let pacer = sitePacers.get(site);
	if (!pacer) {
		pacer = createRequestPacer(getMinRequestIntervalMs(site));
		sitePacers.set(site, pacer);
	}
	return pacer;
}

/**
 * Create a MediaWikiApi instance with the resolved site User-Agent, headers, and read retry policy.
 */
function createApi(site: SiteKey = 'zh', maxAttempts?: number): MediaWikiApi {
	const { api: baseURL, headers, useragent } = resolveSiteConfig(site);
	const cookie = site.startsWith('bwiki:') ? headers.cookie : undefined;
	if (cookie) {
		delete headers.cookie;
	}
	const api = new BotMediaWikiApi({
		baseURL,
		maxAttempts,
		skipRestrictedPageReads: Object.hasOwn(config.moegirl.sites, site),
		requestPacer: getSitePacer(site),
		fexiosConfigs: {
			headers: {
				...headers,
				'user-agent': useragent,
			},
		},
	});
	if (cookie) {
		// Keep the BWIKI cookie when Fexios starts sending the server's session cookies.
		api.request.cookieJar?.parseCookieHeader(cookie, new URL(baseURL).hostname);
	}
	return api;
}

async function loginWithBotPassword(
	api: MediaWikiApi,
	username: string,
	password: string,
	retry = WRITE_MAX_ATTEMPTS,
	site = getWikiSiteLabel(api.config.baseURL),
): Promise<void> {
	try {
		const result = await api.login(username, password, undefined, { retry, noCache: true });
		logger.success(`[${site}] 登录成功`, result);
	} catch (error) {
		logger.error(`[${site}] 登录失败`, describeLoginFailure(error));
		throw error;
	}
}

/**
 * Create a MediaWikiApi instance and log in with a configured bot account.
 */
async function createAndLogin(
	site: SiteKey,
	accountKey: AccountKey,
	retry = WRITE_MAX_ATTEMPTS,
	maxAttempts?: number,
): Promise<MediaWikiApi> {
	const siteConfig: SiteConfig = resolveSiteConfig(site);
	const account = siteConfig[accountKey];
	if (!account?.name || !account?.password) {
		throw new Error(`[${site}] Missing credentials for ${accountKey}`);
	}
	const api = createApi(site, maxAttempts);
	await loginWithBotPassword(api, account.name, account.password, retry);
	return api;
}

export {
	createApi,
	createAndLogin,
	getMinRequestIntervalMs,
	loginWithBotPassword,
};

export type { SiteKey, AccountKey };
export default createApi;
