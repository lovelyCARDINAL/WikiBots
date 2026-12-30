import assert from 'node:assert/strict';
import process from 'node:process';
import { test } from 'node:test';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { main } from '#moegirl/homepage-image-protection.ts';

function unexpectedLogin(): never {
	throw new Error('Invalid homepage data must stop the task before Wiki login');
}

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

	await assert.rejects(() => main(unexpectedLogin), /Expected a string imageSrc/);
	assert.equal(invalidReads, 4);
});

test('empty groups and intentionally blank images cannot produce an empty protection list', async (t) => {
	t.mock.method(globalThis, 'fetch', (request: Request) => {
		assert.equal(new URL(request.url).hostname, 'storage.moegirl.org.cn');
		return Promise.resolve(Response.json({ index: [{ pages: [] }, { pages: [{ title: 'Text only' }, { imageSrc: '' }] }] }));
	});

	await assert.rejects(() => main(unexpectedLogin), /no recognizable images/);
});

test('a malformed text-only entry stops reconciliation even when other feeds have images', async (t) => {
	let malformedReads = 0;
	t.mock.method(globalThis, 'fetch', (request: Request) => {
		const url = new URL(request.url);
		assert.equal(url.hostname, 'storage.moegirl.org.cn');
		if (url.pathname.endsWith('/banner-slider.json')) {
			malformedReads++;
			return Promise.resolve(Response.json({ index: [{ pages: [{}] }] }, { headers: { 'retry-after': '0' } }));
		}
		const pages = [{ imageSrc: 'https://img.moegirl.org.cn/common/a/ab/Test.png' }];
		return Promise.resolve(Response.json({ index: [{ pages }] }, { headers: { 'retry-after': '0' } }));
	});

	await assert.rejects(() => main(unexpectedLogin), /Expected a title/);
	assert.equal(malformedReads, 4);
});

test('valid text-only cards and direct uploads are ignored, while a missing file can create an alert', async (t) => {
	const edits: FormData[] = [];
	t.mock.method(globalThis, 'fetch', (request: Request) => {
		const url = new URL(request.url);
		assert.equal(url.hostname, 'storage.moegirl.org.cn');
		const pages = url.pathname.endsWith('/banner-slider.json')
			? [
				{ title: 'Text only' },
				{ imageSrc: 'https://storage.moegirl.org.cn/console-plus/uploads/example.png' },
				{ imageSrc: 'https://img.moegirl.org.cn/common/a/ab/Missing.png' },
			]
			: [];
		return Promise.resolve(Response.json({ index: [{ pages }] }));
	});
	const fetchWiki: typeof fetch = async (request) => {
		assert.ok(request instanceof Request);
		const url = new URL(request.url);
		assert.ok(['cm.wiki.example.invalid', 'zh.wiki.example.invalid'].includes(url.hostname));
		if (request.method === 'GET') {
			return Response.json({ query: { tokens: { csrftoken: 'mock-csrf' } } });
		}
		const form = await request.formData();
		const action = form.get('action') ?? url.searchParams.get('action');
		switch (action) {
			case 'query':
				assert.equal(form.get('titles'), 'File:Missing.png');
				return Response.json({ query: { pages: [{ title: 'File:Missing.png', missing: true }] } });
			case 'parse':
				return Response.json({ parse: { wikitext: '[]' } });
			case 'edit':
				edits.push(form);
				return Response.json({ edit: { result: 'Success' } });
			default:
				throw new Error(`Unexpected action: ${String(action)}`);
		}
	};

	await main((site) => Promise.resolve(new BotMediaWikiApi({
		baseURL: `https://${site}.wiki.example.invalid/api.php`,
		fexiosConfigs: { fetch: fetchWiki },
	})));
	assert.equal(edits.length, 2);
	const [alert, inventory] = edits;
	assert.equal(alert.get('title'), 'User_talk:星海子/MainpageImage.json');
	assert.equal(alert.get('section'), 'new');
	assert.equal(alert.has('nocreate'), false);
	assert.match(String(alert.get('text')), /页面不存在：File:Missing\.png/);
	assert.doesNotMatch(String(alert.get('text')), /console-plus|非法图片/);
	assert.equal(inventory.get('title'), 'User:星海子/BotData/mainpageImage.json');
	assert.equal(inventory.get('nocreate'), '1');
});

test('a protection refusal leaves the homepage inventory and old protections intact', async (t) => {
	const { exitCode } = process;
	t.after(() => { process.exitCode = exitCode; });
	process.exitCode = undefined;
	const warnings = t.mock.method(console, 'warn', () => {});
	t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
		index: [{ pages: [{ imageSrc: 'https://img.moegirl.org.cn/common/a/ab/Protected.png' }] }],
	})));
	const actions: string[] = [];
	const fetchWiki: typeof fetch = async (request) => {
		assert.ok(request instanceof Request);
		if (request.method === 'GET') {
			return Response.json({ query: { tokens: { csrftoken: 'mock-csrf' } } });
		}
		const form = await request.formData();
		const action = String(form.get('action') ?? new URL(request.url).searchParams.get('action'));
		actions.push(action);
		if (action === 'query') {
			return Response.json({ query: { pages: [{ title: 'File:Protected.png', protection: [] }] } });
		}
		assert.equal(action, 'protect');
		assert.equal(form.get('title'), 'File:Protected.png');
		return Response.json({ errors: [{ code: 'protectedpage', text: 'Cannot change protection' }] });
	};
	await main((site) => Promise.resolve(new BotMediaWikiApi({
		baseURL: `https://${site}.wiki.example.invalid/api.php`,
		fexiosConfigs: { fetch: fetchWiki },
	})));
	assert.deepEqual(actions, ['query', 'protect']);
	assert.equal(process.exitCode, 1);
	assert.match(String(warnings.mock.calls[0]?.arguments[0]), /File:Protected\.png.*protectedpage/);
});

test('a refused inventory edit never removes the old file protection', async (t) => {
	const { exitCode } = process;
	t.after(() => { process.exitCode = exitCode; });
	process.exitCode = undefined;
	t.mock.method(globalThis, 'fetch', () => Promise.resolve(Response.json({
		index: [{ pages: [{ imageSrc: 'https://img.moegirl.org.cn/common/a/ab/New.png' }] }],
	})));
	const actions: string[] = [];
	const fetchWiki: typeof fetch = async (request) => {
		assert.ok(request instanceof Request);
		if (request.method === 'GET') {
			return Response.json({ query: { tokens: { csrftoken: 'mock-csrf' } } });
		}
		const form = await request.formData();
		const action = String(form.get('action') ?? new URL(request.url).searchParams.get('action'));
		actions.push(action);
		switch (action) {
			case 'query': return Response.json({ query: { pages: [{ title: 'File:New.png', protection: [] }] } });
			case 'protect':
				assert.equal(form.get('title'), 'File:New.png');
				return Response.json({ protect: { title: 'File:New.png' } });
			case 'parse': return Response.json({ parse: { wikitext: '["File:Old.png"]' } });
			case 'edit': return Response.json({ errors: [{ code: 'protectedpage', text: 'Cannot update inventory' }] });
			default: throw new Error(`Unexpected action: ${action}`);
		}
	};
	await main((site) => Promise.resolve(new BotMediaWikiApi({
		baseURL: `https://${site}.wiki.example.invalid/api.php`,
		fexiosConfigs: { fetch: fetchWiki },
	})));
	assert.deepEqual(actions, ['query', 'protect', 'parse', 'edit']);
	assert.equal(process.exitCode, 1);
});
