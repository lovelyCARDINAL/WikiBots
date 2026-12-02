import { existsSync } from 'node:fs';
import { env } from 'node:process';
import baseConfig, {
	defineLocalConfig,
	type AccountCredentials,
	type AccountKey,
	type AppConfig,
	type BwikiSiteKey,
	type DeepPartial,
	type MoegirlSiteKey,
	type SiteConfig,
	type SiteKey,
} from './default.ts';

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively merge a partial override object into a base config object.
 * Explicit `undefined` values in `override` are ignored.
 */
function deepMerge<T>(base: T, override: DeepPartial<T>): T {
	if (!isPlainObject(base) || !isPlainObject(override)) {
		return override === undefined ? base : override as T;
	}

	const result: Record<string, unknown> = { ...base };
	for (const [key, overrideValue] of Object.entries(override)) {
		if (overrideValue === undefined) {
			continue;
		}
		const baseValue = result[key];
		if (isPlainObject(baseValue) && isPlainObject(overrideValue)) {
			result[key] = deepMerge(baseValue, overrideValue);
		} else {
			result[key] = overrideValue;
		}
	}
	return result as T;
}

const localUrl = new URL('./localConfig.ts', import.meta.url);
let localOverrides: DeepPartial<AppConfig> | undefined;

if (!env.NO_LOCAL_CONFIG && existsSync(localUrl)) {
	const mod = await import(localUrl.href) as { default?: DeepPartial<AppConfig> };
	localOverrides = mod.default;
}

const config: AppConfig = localOverrides
	? deepMerge<AppConfig>(baseConfig, {
		...localOverrides,
		ghaccess: localOverrides.ghaccess || baseConfig.ghaccess,
	})
	: baseConfig;

type ResolvedSiteConfig = SiteConfig & {
	useragent: string;
	headers: Record<string, string>;
};

/**
 * Resolve a site key (defaulting to Moegirl `zh`) into its endpoint, credentials, UA, and headers.
 */
function resolveSiteConfig(site: SiteKey = 'zh', targetConfig: AppConfig = config): ResolvedSiteConfig {
	if (site === 'meta') {
		const metaCfg: SiteConfig & { useragent: string } = targetConfig.meta;
		return {
			...metaCfg,
			useragent: metaCfg.useragent,
			headers: { ...metaCfg.headers },
		};
	}

	if (site === 'qiuwen') {
		const qiuwenCfg: SiteConfig & { useragent: string } = targetConfig.qiuwen;
		return {
			...qiuwenCfg,
			useragent: qiuwenCfg.useragent,
			headers: { ...qiuwenCfg.headers },
		};
	}

	if (site.startsWith('bwiki:')) {
		const bwikiKey = site.slice('bwiki:'.length) as BwikiSiteKey;
		const siteCfg: SiteConfig = targetConfig.bwiki.sites[bwikiKey];
		return {
			...siteCfg,
			useragent: siteCfg.useragent ?? targetConfig.bwiki.useragent,
			headers: {
				...targetConfig.bwiki.headers,
				...siteCfg.headers,
			},
		};
	}

	const siteCfg: SiteConfig = targetConfig.moegirl.sites[site as MoegirlSiteKey];
	return {
		...siteCfg,
		useragent: siteCfg.useragent ?? targetConfig.moegirl.useragent,
		headers: { ...siteCfg.headers },
	};
}

/**
 * Return a short human-readable label for a MediaWiki API endpoint URL.
 */
function getWikiSiteLabel(endpoint: string, targetConfig: AppConfig = config): string {
	for (const [key, siteCfg] of Object.entries(targetConfig.moegirl.sites)) {
		if (siteCfg.api === endpoint) {
			return key;
		}
	}
	if (targetConfig.meta.api === endpoint) {
		return 'meta';
	}
	if (targetConfig.qiuwen.api === endpoint) {
		return 'qiuwen';
	}
	for (const [key, siteCfg] of Object.entries(targetConfig.bwiki.sites)) {
		if (siteCfg.api === endpoint) {
			return `bwiki:${key}`;
		}
	}
	try {
		return new URL(endpoint).hostname;
	} catch {
		return endpoint;
	}
}

export {
	deepMerge,
	defineLocalConfig,
	getWikiSiteLabel,
	resolveSiteConfig,
};

export type {
	AccountCredentials,
	AccountKey,
	AppConfig,
	BwikiSiteKey,
	DeepPartial,
	MoegirlSiteKey,
	ResolvedSiteConfig,
	SiteConfig,
	SiteKey,
};

export default config;
