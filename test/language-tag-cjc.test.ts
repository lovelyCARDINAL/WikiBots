import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyChineseCandidates, createChineseClassifier } from '../tasks/moegirl/lib/language-tag-cjc.ts';

const header = 'Languages: zh-hans,zh-hant,ja MinLogProb: -16.0';

test('CJC uses unigram and adjacent-pair scores with the original tie behavior', () => {
	const classify = createChineseClassifier([
		header,
		'学 -2 -10 -7',
		'習 -10 -2 -7',
		'和 -5 -5 -5',
		'平 -5 -5 -5',
		'和平 -6 -8 -2',
		'平和 -5 -8 -7',
		'中 -2 -2 -8',
		'人 0 -2 -3',
		'文字 -20 -21 -22',
	].join('\n'));
	assert.equal(classify('学'), 'zh-Hans');
	assert.equal(classify('習'), 'zh-Hant');
	assert.equal(classify('中'), 'zh-Hans', 'a simplified/traditional tie favors simplified');
	assert.equal(classify('和'), null, 'a Chinese/Japanese tie is not reported');
	assert.equal(classify('和平'), null, 'the pair favors Japanese');
	assert.equal(classify('平和'), 'zh-Hans', 'the reverse pair favors Chinese');
	assert.equal(classify('平，和'), null, 'punctuation resets adjacency');
	assert.equal(classify('学カ'), null, 'substantial kana favors Japanese');
	assert.equal(classify(`${'学'.repeat(100) }カ`), 'zh-Hans', 'one percent or less kana does not force Japanese');
	assert.equal(classify('𠀀ABC'), null, 'there are no model hits');
	assert.equal(classify('人'), 'zh-Hant', 'a zero unigram remains an absent hit with its existing score semantics');
});

test('CJC rejects malformed model headers and entries', () => {
	assert.throws(() => createChineseClassifier('Languages: zh,ja MinLogProb: -16.0'), /标头/u);
	assert.throws(() => createChineseClassifier(`${header }\n学 -2 nope -7`), /概率列/u);
});

test('CJC does not access the model for an empty batch', async () => {
	assert.deepEqual(await classifyChineseCandidates([]), []);
});

test('CJC shares in-flight loads but lets the next batch retry after failure', async (t) => {
	const path = process.env.CJC_MODEL_PATH;
	delete process.env.CJC_MODEL_PATH;
	t.after(() => {
		if (path !== undefined) {
			process.env.CJC_MODEL_PATH = path;
		}
	});
	let requests = 0;
	t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response(null, { status: ++requests === 1 ? 503 : 502 })));

	await Promise.all([
		assert.rejects(classifyChineseCandidates(['学']), /HTTP 503/u),
		assert.rejects(classifyChineseCandidates(['習']), /HTTP 503/u),
	]);
	assert.equal(requests, 1);
	await assert.rejects(classifyChineseCandidates(['学']), /HTTP 502/u);
	assert.equal(requests, 2);
});

test('CJC retains distinct double unigram and float32 bigram scores at near ties', () => {
	const classify = createChineseClassifier([
		header,
		'中 -1.0000000001 -1 -4',
		'文 -1 -1 -4',
		'和 -1 -1 -4',
		'平 -1 -1 -4',
		'和平 -1.00000001 -1 -4',
	].join('\n'));
	assert.equal(classify('中文'), 'zh-Hant', 'unigram double precision preserves the difference');
	assert.equal(classify('和平'), 'zh-Hans', 'bigram float32 rounds to a Chinese tie');
	assert.equal(classify(`${'和'.repeat(100)}カ平`), 'zh-Hans', 'a small kana ratio retains the original scoring semantics');
});
