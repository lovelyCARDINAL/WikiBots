import type { MediaWikiApi } from 'wiki-saikou';
import config, { getWikiSiteLabel } from '#lib/config/index.ts';
import logger, { c } from '#lib/runtime/logger.ts';

async function clientLogin(
	api: MediaWikiApi,
	username: string,
	password: string | undefined = config.moegirl.password,
) {
	const site = getWikiSiteLabel(api.baseURL);
	try {
		if (!password) {
			throw new Error('Missing password for clientLogin');
		}
		const { data } = await api.postWithToken<{
			clientlogin?: { status?: string; username?: string; message?: string };
		}>(
			'login',
			{
				action: 'clientlogin',
				username,
				password,
				loginreturnurl: api.baseURL || config.moegirl.sites.zh.api,
			},
			{
				tokenName: 'logintoken',
				retry: 15,
				noCache: true,
			},
		);
		if (data.clientlogin?.status === 'PASS') {
			logger.success(`[${site}] 登录成功`, c.cyan(data.clientlogin.username || username));
			return data;
		}
		throw new Error(data.clientlogin?.message || 'clientlogin failed');
	} catch (err) {
		logger.error(`[${site}] 登录失败`, err instanceof Error ? err.message : String(err));
		throw err;
	}
}

export default clientLogin;
