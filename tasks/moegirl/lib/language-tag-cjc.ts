// Adapted from CJClassifier 1.0.5, Copyright 2026 Jeremy Lilley.
// SPDX-License-Identifier: Apache-2.0 — see licenses/CJClassifier.txt.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { gunzipSync } from 'node:zlib';

type ChineseVariant = 'zh-Hans' | 'zh-Hant';
type Classify = (text: string) => ChineseVariant | null;

const modelVersion = '1.0.5';
const modelCommit = '859c2bdca31c83b30a9d626fd04e2a79f081e61a';
const modelUrl = `https://raw.githubusercontent.com/jlpka/cjclassifier/${modelCommit}/core/src/main/resources/com/jlpka/cjclassifier/cjlogprobs.gz`;
const modelSha256 = 'b0fcb1e82dac11d2e11710012b563f7b19ee3e92ce6a01e7de806bcaadfc012f';

const minHan = 0x3400;
const maxHan = 0x9FFF;
const laneCount = 3;
const kana = /[\u3040-\u30FF\u31F0-\u31FF\uFF65-\uFF9F]/u;
const bigramKey = (first: number, second: number): number => first * 0x10000 + second;
const isModelHan = (point: number): boolean => minHan <= point && point <= maxHan;

interface ChineseModel {
	floor: number;
	unigrams: Float64Array;
	bigrams: Map<number, number>;
	bigramScores: Float32Array;
}

function parseChineseModel(model: string): ChineseModel {
	const [header, ...lines] = model.split('\n');
	const floorMatch = /(?:^| )MinLogProb: (\S+)/u.exec(header);
	const floor = Number(floorMatch?.[1]);
	if (!header.startsWith('Languages: zh-hans,zh-hant,ja ') || !Number.isFinite(floor) || floor >= 0) {
		throw new Error('CJC 模型标头无效。');
	}

	// The Python implementation stores unigram probabilities as doubles and
	// bigram probabilities as float32. Keep both precisions for close scores.
	const unigrams = new Float64Array((maxHan - minHan + 1) * laneCount);
	const bigrams = new Map<number, number>();
	const bigramScores = new Float32Array(lines.length * laneCount);
	for (const line of lines) {
		if (!line) {
			continue;
		}
		const [key, ...columns] = line.split(' ');
		const values = columns.map(Number);
		if (values.length !== laneCount || columns.some((x) => !x) || !values.every(Number.isFinite)) {
			throw new Error('CJC 模型概率列无效。');
		}
		const [first, second, extra] = [...key];
		const a = first?.codePointAt(0) ?? 0;
		const b = second?.codePointAt(0) ?? 0;
		if (!second && isModelHan(a)) {
			unigrams.set(values.map((value) => Math.max(value, floor)), (a - minHan) * laneCount);
		} else if (!extra && isModelHan(a) && isModelHan(b) && values.some((value) => value !== 0 && value >= floor)) {
			const keyNumber = bigramKey(a, b);
			const offset = bigrams.get(keyNumber) ?? bigrams.size * laneCount;
			bigramScores.set(values.map((value) => value === 0 ? floor : Math.max(value, floor)), offset);
			bigrams.set(keyNumber, offset);
		}
	}

	return { floor, unigrams, bigrams, bigramScores };
}

function classifyChineseText(text: string, { floor, unigrams, bigrams, bigramScores }: ChineseModel): ChineseVariant | null {
	const us = [0, 0, 0];
	const bs = [0, 0, 0];
	const uh = [0, 0, 0];
	const bh = [0, 0, 0];
	let kanaCount = 0;
	let hanCount = 0;
	let previous = 0;
	for (const character of text) {
		if (kana.test(character)) {
			kanaCount++;
			continue;
		}
		const point = character.codePointAt(0) ?? 0;
		if (!isModelHan(point)) {
			previous = 0;
			continue;
		}
		hanCount++;
		const offset = (point - minHan) * laneCount;
		const pair = previous ? bigrams.get(bigramKey(previous, point)) : undefined;
		for (let i = 0; i < laneCount; i++) {
			const u = unigrams[offset + i];
			us[i] += Math.max(u, floor);
			if (u !== 0) {
				uh[i]++;
			}
			if (pair !== undefined) {
				const p = bigramScores[pair + i];
				bs[i] += Math.max(p, floor);
				if (p !== 0) {
					bh[i]++;
				}
			}
		}
		previous = point;
	}
	const maxUnigrams = Math.max(...uh);
	if (!maxUnigrams || kanaCount / (kanaCount + hanCount) > 0.01) {
		return null;
	}
	const maxBigrams = Math.max(...bh);
	const scores = us.map((score, i) => score + (maxUnigrams - uh[i]) * floor + bs[i] + (maxBigrams - bh[i]) * floor);
	const [hans, hant, ja] = scores;
	// Chinese/Japanese ties are not reported; Hans wins only Hans/Hant ties.
	return Math.max(hans, hant) > ja ? hans >= hant ? 'zh-Hans' : 'zh-Hant' : null;
}

/** Port the pinned Python model's batch labels, not its general-purpose API. */
export function createChineseClassifier(model: string): Classify {
	const parsed = parseChineseModel(model);
	return (text) => classifyChineseText(text, parsed);
}

async function loadChineseClassifier(): Promise<Classify> {
	// An optional local copy supports offline runs; its checksum must match too.
	const path = process.env.CJC_MODEL_PATH;
	let model: Buffer;
	if (path) {
		model = await readFile(path);
	} else {
		const response = await fetch(modelUrl, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
		if (!response.ok) {
			throw new Error(`下载 CJC ${modelVersion} 模型失败：HTTP ${response.status}`);
		}
		model = Buffer.from(await response.arrayBuffer());
	}
	if (createHash('sha256').update(model).digest('hex') !== modelSha256) {
		throw new Error(`CJC ${modelVersion} 模型 SHA-256 校验失败。`);
	}
	return createChineseClassifier(gunzipSync(model, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8'));
}

let classifier: Promise<Classify> | undefined;

/** Load one pinned model per process. Classification never sends candidate text over the network. */
export async function classifyChineseCandidates(texts: readonly string[]): Promise<Array<ChineseVariant | null>> {
	if (!texts.length) {
		return [];
	}
	classifier ??= loadChineseClassifier().catch((error: unknown) => {
		classifier = undefined;
		throw error;
	});
	const classify = await classifier;
	return texts.map(classify);
}
