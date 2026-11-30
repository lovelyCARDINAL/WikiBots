import assert from 'node:assert/strict';
import { test } from 'node:test';
import { main } from '../src/File/mainpageImages.ts';

test('an invalid homepage feed prevents the job from reaching the Wiki APIs', async (t) => {
	let invalidReads = 0;
	t.mock.method(globalThis, 'fetch', (request: Request) => {
		const url = new URL(request.url);
		assert.equal(url.hostname, 'storage.moegirl.org.cn');
		if (url.pathname.endsWith('/banner-slider.json')) {
			invalidReads++;
			const invalid = invalidReads === 1 ? null : { index: [{ pages: [{ imageSrc: 123 }] }] };
			return Promise.resolve(Response.json(invalid, { headers: { 'retry-after': '0' } }));
		}
		return Promise.resolve(Response.json({ index: [{ pages: [{ imageSrc: 'https://img.moegirl.org.cn/common/a/ab/Test.png' }] }] }));
	});

	await assert.rejects(main, /Expected a string imageSrc/);
	assert.equal(invalidReads, 4);
});

test('empty groups and intentionally blank images cannot produce an empty protection list', async (t) => {
	t.mock.method(globalThis, 'fetch', (request: Request) => {
		assert.equal(new URL(request.url).hostname, 'storage.moegirl.org.cn');
		return Promise.resolve(Response.json({ index: [{ pages: [] }, { pages: [{ title: 'Text only' }, { imageSrc: '' }] }] }));
	});

	await assert.rejects(main, /no recognizable images/);
});
