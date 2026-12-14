import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTitleblacklistSync } from '#moegirl/lib/titleblacklist-sync.ts';

const zh = "#'''''机器人识别处，请勿修改本行。'''''";
const cm = " #'''''以下内容由机器人同步自[[zhmoe:MediaWiki:Titleblacklist]]，请勿修改本行和下文。'''''";
const global = '\n #{{color|red|GLOBAL USERNAMEBLACKLIST}}\n NewUser <newaccountonly>\n\n #{{color|red|GLOBAL TITLEBLACKLIST}}\n NewTitle <noedit>';
const source = '# zh-only\n' + zh + '\n' + global;
const local = '# <onlyinclude></onlyinclude>\n CommonsOnly <noedit>\n' + cm + '\n';
const target = local + global.replace('NewTitle', 'OldTitle');

test('copies only the global sections and leaves the Commons prefix unchanged', () => {
	const synced = local + global;
	assert.equal(buildTitleblacklistSync(source, target), synced);
	assert.equal(buildTitleblacklistSync(source, synced), synced);
});

test('rejects missing and duplicate boundaries and incomplete global sections', () => {
	assert.throws(() => buildTitleblacklistSync(source.replace(zh, ''), target), /marker/);
	assert.throws(() => buildTitleblacklistSync(source, target + '\n' + cm), /marker/);
	assert.throws(() => buildTitleblacklistSync(zh + '\n# truncated', target), /global sections/);
});
