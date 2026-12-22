import type { MediaWikiApi } from 'wiki-saikou';
import config, { getWikiSiteLabel } from '#lib/config/index.ts';
import logger, { c } from '#lib/runtime/logger.ts';
import { hasPrivateWikiLogs, wikiLogError } from '#lib/runtime/wikiLogPolicy.ts';

async function clientLogin(
	api: MediaWikiApi,
	username: string,
	password: string | undefined = config.moegirl.password,
) {
	const site = getWikiSiteLabel(api.config.baseURL);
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
				loginreturnurl: api.config.baseURL || config.moegirl.sites.zh.api,
			},
			{
				tokenName: 'logintoken',
				noCache: true,
			},
		);
		if (data.clientlogin?.status === 'PASS') {
			if (hasPrivateWikiLogs()) {
				logger.success(`[${site}] 登录成功`);
			} else {
				logger.success(`[${site}] 登录成功`, c.cyan(data.clientlogin.username || username));
			}
			return data;
		}
		throw new Error(data.clientlogin?.message || 'clientlogin failed');
	} catch (err) {
		logger.error(`[${site}] 登录失败`, wikiLogError(err));
		throw err;
	}
}

export default clientLogin;
