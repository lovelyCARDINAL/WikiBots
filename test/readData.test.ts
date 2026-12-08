import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import readData from '#lib/runtime/readData.ts';

test('readData loads JSON files from the repository data directory', async () => {
	for (const name of ['moegirl/overrideCategory.json', 'moegirl/brokenFiles.json', 'moegirl/language-tags.json', 'qiuwen/navboxWrappers.json']) {
		const expected = await readFile(new URL(`../data/${name}`, import.meta.url), 'utf8');
		assert.equal(await readData(name), expected, name);
	}
});
