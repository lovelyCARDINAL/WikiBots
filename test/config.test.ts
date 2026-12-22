import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useBwikiParser } from '#bwiki/valorant/lib/parser.ts';
import baseConfig, { type AppConfig } from '#lib/config/default.ts';
import {
	deepMerge,
	defineLocalConfig,
	getWikiSiteLabel,
	resolveSiteConfig,
} from '#lib/config/index.ts';
import { useQiuwenParser } from '#qiuwen/lib/parser.ts';

describe('config', () => {
	it('deepMerge merges nested overrides without clobbering sibling keys or applying undefined', () => {
		const merged = deepMerge<AppConfig>(baseConfig, defineLocalConfig({
			moegirl: {
				useragent: 'CustomUA/1.0',
				password: undefined,
				sites: {
					zh: {
						bot: { password: 'secret-bot-password' },
					},
				},
			},
			bwiki: {
				sites: {
					valorant: {
						bot: { password: 'bwiki-password' },
					},
				},
			},
		}));

		assert.equal(merged.moegirl.useragent, 'CustomUA/1.0');
		assert.equal(merged.moegirl.password, baseConfig.moegirl.password);
		assert.equal(merged.moegirl.sites.zh.bot?.name, baseConfig.moegirl.sites.zh.bot?.name);
		assert.equal(merged.moegirl.sites.zh.bot?.password, 'secret-bot-password');
		assert.equal(merged.moegirl.sites.cm.api, baseConfig.moegirl.sites.cm.api);
		assert.equal(merged.bwiki.sites.valorant.bot?.password, 'bwiki-password');
	});

	it('resolveSiteConfig resolves moegirl default, meta, and bwiki:valorant', () => {
		const zh = resolveSiteConfig('zh', baseConfig);
		assert.equal(zh.api, 'https://mzh.moegirl.org.cn/api.php');
		assert.equal(zh.useragent, baseConfig.moegirl.useragent);
		assert.deepEqual(zh.headers, {});

		const meta = resolveSiteConfig('meta', baseConfig);
		assert.equal(meta.api, 'https://meta.wikimedia.org/w/api.php');
		assert.equal(meta.useragent, baseConfig.meta.useragent);

		const valorant = resolveSiteConfig('bwiki:valorant', baseConfig);
		assert.equal(valorant.api, 'https://wiki.biligame.com/valorant/api.php');
		assert.equal(valorant.useragent, baseConfig.bwiki.useragent);
		assert.equal(valorant.headers.cookie, 'SESSDATA=INVALID');

		const qiuwen = resolveSiteConfig('qiuwen', baseConfig);
		assert.equal(qiuwen.api, 'https://www.qiuwenbaike.cn/api.php');
		assert.equal(qiuwen.useragent, baseConfig.qiuwen.useragent);
		assert.deepEqual(qiuwen.headers, {});
	});

	it('getWikiSiteLabel maps known endpoints and falls back to hostname', () => {
		assert.equal(getWikiSiteLabel('https://mzh.moegirl.org.cn/api.php', baseConfig), 'zh');
		assert.equal(getWikiSiteLabel('https://meta.wikimedia.org/w/api.php', baseConfig), 'meta');
		assert.equal(getWikiSiteLabel('https://wiki.biligame.com/valorant/api.php', baseConfig), 'bwiki:valorant');
		assert.equal(getWikiSiteLabel('https://www.qiuwenbaike.cn/api.php', baseConfig), 'qiuwen');
		assert.equal(getWikiSiteLabel('https://example.org/w/api.php', baseConfig), 'example.org');
	});

	it('useQiuwenParser and useBwikiParser load standalone parser configs', () => {
		const qiuwenParser = useQiuwenParser();
		assert.equal(qiuwenParser.normalizeTitle('QW:首页').getTitle(), 'Project:首页');

		const bwikiParser = useBwikiParser('valorant');
		assert.equal(bwikiParser.normalizeTitle('无畏契约:首页').getTitle(), 'Project:首页');
	});
});
