import { env } from 'node:process';

interface AccountCredentials {
	account?: string;
	name?: string;
	password?: string;
}

interface SiteConfig {
	api: string;
	useragent?: string;
	headers?: Record<string, string>;
	bot?: AccountCredentials;
	abot?: AccountCredentials;
	ibot?: AccountCredentials;
	sbot?: AccountCredentials;
	main?: AccountCredentials;
	mod?: AccountCredentials;
}

type MoegirlSiteKey = 'zh' | 'cm' | 'lb' | 'en' | 'ja';
type BwikiSiteKey = 'valorant';
type SiteKey = MoegirlSiteKey | 'meta' | `bwiki:${BwikiSiteKey}` | 'qiuwen';
type AccountKey = 'bot' | 'abot' | 'ibot' | 'main';

type DeepPartial<T> = T extends (...args: never[]) => unknown
	? T
	: T extends readonly unknown[]
		? T
		: T extends object
			? { [K in keyof T]?: DeepPartial<T[K]> }
			: T;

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
		mod: undefined as AccountCredentials | undefined,
	};
}

const defaultUserAgent = 'Hoshimi-bot';

const defaultConfig = {
	ghaccess: env.GITHUB_TOKEN || env.GH_TOKEN || '',
	moegirl: {
		useragent: env.MOEGIRL_API_USER_AGENT || defaultUserAgent, // for WAF
		password: env.MOEGIRL_PASSWORD ?? '', // for clientLogin
		sites: {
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
		},
	},
	meta: {
		api: 'https://meta.wikimedia.org/w/api.php',
		useragent: defaultUserAgent,
	},
	bwiki: {
		useragent: `${env.BWIKI_API_USER_AGENT || 'Hoshi4mi-bot'} (Github Actions) `, // for WAF
		headers: {
			cookie: 'SESSDATA=INVALID',
		} as Record<string, string>,
		sites: {
			valorant: {
				api: 'https://wiki.biligame.com/valorant/api.php',
				bot: {
					name: 'Hoshi4mi-bot@bot',
					password: env.BWIKI_VALORANT_BOT ?? '',
				},
			},
		},
	},
	qiuwen: {
		api: 'https://www.qiuwenbaike.cn/api.php',
		useragent: env.QIUWEN_API_USER_AGENT || defaultUserAgent,
		bot: {
			name: 'Hoshimi-bot@gha',
			password: env.QIUWEN_BOT ?? '',
		},
	},
};

type AppConfig = typeof defaultConfig;

/**
 * Identity helper providing TypeScript autocomplete for `localConfig.ts`.
 */
function defineLocalConfig(overrides: DeepPartial<AppConfig>): DeepPartial<AppConfig> {
	return overrides;
}

export { defineLocalConfig };

export type {
	AccountCredentials,
	AccountKey,
	AppConfig,
	BwikiSiteKey,
	DeepPartial,
	MoegirlSiteKey,
	SiteConfig,
	SiteKey,
};
export default defaultConfig;
