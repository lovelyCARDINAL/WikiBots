import { env } from 'process';

function createSiteBotConfig(api: string, prefix: 'ZH' | 'CM') {
	return {
		api,
		bot: {
			name: '机娘星海酱@tf',
			password: env[`${prefix}_BOT`] ?? '',
		},
		abot: {
			account: '星海-adminbot',
			name: '星海-adminbot@tf',
			password: env[`${prefix}_ABOT`] ?? '',
		},
		ibot: {
			name: '星海-interfacebot@tf',
			password: env[`${prefix}_IBOT`] ?? '',
		},
		sbot: {
			account: '星海-oversightbot',
		},
		main: {
			name: '星海子@gha',
			password: env[`${prefix}_MAIN`] ?? '',
		},
	};
}

const defaultUserAgent = 'Hoshimi-bot';

const config = {
	useragent: env.MOEGIRL_API_USER_AGENT || defaultUserAgent, // for WAF
	password: env.MOEGIRL_PASSWORD ?? '', // for clientLogin
	zh: createSiteBotConfig('https://mzh.moegirl.org.cn/api.php', 'ZH'),
	cm: createSiteBotConfig('https://commons.moegirl.org.cn/api.php', 'CM'),
	lb: {
		api: 'https://library.moegirl.org.cn/api.php',
		abot: {
			account: '星海-adminbot',
		},
	},
	en: {
		api: 'https://en.moegirl.org.cn/api.php',
		abot: {
			account: '星海-adminbot',
		},
	},
	ja: {
		api: 'https://ja.moegirl.org.cn/api.php',
		abot: {
			account: '星海-adminbot',
		},
	},
	meta: {
		api: 'https://meta.wikimedia.org/w/api.php',
		useragent: defaultUserAgent,
	},
};

function getWikiSiteLabel(endpoint: string): string {
	const site = Object.entries(config).find(([, value]) => typeof value === 'object' && value.api === endpoint);
	return site?.[0] ?? new URL(endpoint).hostname;
}

export { getWikiSiteLabel };
export default config;
