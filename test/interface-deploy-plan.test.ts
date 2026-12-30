import assert from 'node:assert/strict';
import { test } from 'node:test';
import { collectDefinitionChecks, type InterfaceDeployPlan, validateInterfaceDeployPlan } from '../tasks/moegirl/lib/interface-deploy-plan.ts';

const title = 'MediaWiki:Gadget-Demo.js';
const commit = 'a'.repeat(40);

function plan(): InterfaceDeployPlan {
	return {
		commit,
		edits: [{ site: 'zh', title, text: 'demo();', summary: 'deployment', baseRevision: 1 }],
		checks: [],
		retiredEdits: [],
		skippedSites: [],
	};
}

test('deployment plan rejects invalid scope, summaries and revision IDs before writes', () => {
	const valid = plan();
	assert.deepEqual(validateInterfaceDeployPlan(valid, ['zh'], ''), new Set());
	assert.deepEqual(validateInterfaceDeployPlan(valid, ['zh'], title), new Set());
	const { edits: [edit] } = valid;
	for (const change of [
		{ title: 'User:Example.js' },
		{ site: 'commons' as const },
		{ text: ' ' },
		{ summary: ' ' },
		{ summary: '汉'.repeat(167) },
		{ baseRevision: 0 },
		{ baseRevision: -1 },
		{ baseRevision: 1.5 },
		{ baseRevision: Number.MAX_SAFE_INTEGER + 1 },
	]) {
		assert.throws(() => validateInterfaceDeployPlan({ ...valid, edits: [{ ...edit, ...change }] }, ['zh'], ''), /发布清单无效/);
	}
	assert.throws(() => validateInterfaceDeployPlan(valid, ['zh'], 'MediaWiki:Common.js'), /发布清单无效/);
	assert.throws(() => validateInterfaceDeployPlan({ ...valid, commit: 'invalid' }, ['zh'], ''), /发布计划无效/);
	assert.doesNotThrow(() => validateInterfaceDeployPlan({ ...valid, edits: [{ ...edit, baseRevision: null }] }, ['zh'], ''));
});

test('deployment plan rejects omitted, surplus and duplicate definition dependency checks', () => {
	const valid = plan();
	const definition = {
		site: 'zh' as const, title: 'MediaWiki:Gadgets-definition', text: '== browsing ==\n* Demo[ResourceLoader|type=general]|Demo.js\n',
		baseRevision: 2, summary: 'deployment',
	};
	const edits = [...valid.edits, definition];
	const check = { site: 'zh' as const, title, baseRevision: 1 };
	assert.doesNotThrow(() => validateInterfaceDeployPlan({ ...valid, edits, checks: [check] }, ['zh'], ''));
	for (const checks of [ [], [check, check], [{ ...check, title: 'MediaWiki:Gadget-Other.js' }], [{ ...check, baseRevision: null }] ]) {
		assert.throws(() => validateInterfaceDeployPlan({ ...valid, edits, checks }, ['zh'], ''), /发布清单无效/);
	}
	assert.throws(() => validateInterfaceDeployPlan({ ...valid, edits: [...valid.edits, { ...definition, baseRevision: null }], checks: [check] }, ['zh'], ''), /发布清单无效/);
	const creation = [{ ...valid.edits[0], baseRevision: null }, definition];
	assert.doesNotThrow(() => validateInterfaceDeployPlan({ ...valid, edits: creation, checks: [{ ...check, baseRevision: null }] }, ['zh'], ''));
});

test('deployment plan keeps skipped sites and retired targets separate from publication', () => {
	const valid = plan();
	const skipped = { site: 'commons' as const, reason: 'Unavailable' };
	assert.deepEqual(validateInterfaceDeployPlan({ ...valid, skippedSites: [skipped] }, ['zh', 'commons'], ''), new Set(['commons']));
	for (const skippedSites of [ [skipped, skipped], [{ ...skipped, reason: ' ' }], [{ ...skipped, reason: 'two\nlines' }], [{ ...skipped, site: 'zh' as const }] ]) {
		assert.throws(() => validateInterfaceDeployPlan({ ...valid, skippedSites }, ['zh', 'commons'], ''), /跳过站点/);
	}
	const retired = { site: 'zh' as const, title: 'MediaWiki:Gadget-Old.js', baseRevision: 10, summary: 'retire' };
	assert.doesNotThrow(() => validateInterfaceDeployPlan({ ...valid, retiredEdits: [retired] }, ['zh'], ''));
	for (const retiredEdits of [ [retired, retired], [{ ...retired, title }], [{ ...retired, baseRevision: 0 }], [{ ...retired, title: 'User:Old.js' }], [{ ...retired, summary: '' }] ]) {
		assert.throws(() => validateInterfaceDeployPlan({ ...valid, retiredEdits }, ['zh'], ''), /退役标记计划无效/);
	}
});

test('definition preflight requires matching resource model or an explicit creation plan', () => {
	const edit = plan().edits[0];
	const current = {
		title, ns: 8, revisions: [{ revid: 12, slots: { main: { contentmodel: 'javascript', content: 'demo();' } } }],
	};
	const map = new Map([ [title, current] ]);
	assert.deepEqual(collectDefinitionChecks('zh', [title], [], map), [{ site: 'zh', title, baseRevision: 12 }]);
	for (const change of [
		{ ns: 0 }, { invalid: true }, { redirect: true }, { revisions: [] },
		{ revisions: [{ revid: 12, slots: { main: { contentmodel: 'css', content: 'demo();' } } }] },
	]) {
		assert.throws(() => collectDefinitionChecks('zh', [title], [edit], new Map([ [title, { ...current, ...change }] ])), /定义引用未就绪/);
	}
	const metadata = '{{GHIACode|page=GHIA:MoegirlPediaInterfaceCodes/blob/master/src/gadgets/Demo/Gadget-Demo.js|unusedAt=20261205050001}}';
	const envelope = "/**\n * -----\n * !!! DON'T MODIFY THIS PAGE MANUALLY, YOUR CHANGES WILL BE OVERWRITTEN !!!\n * -----\n */\n"
		+ `var _addText = '${metadata}';\n\n/* <pre> */\ndemo();\n/* </pre> */`;
	const marked = { ...current, revisions: [{ revid: 12, slots: { main: { contentmodel: 'javascript', content: envelope } } }] };
	const markedMap = new Map([ [title, marked] ]);
	assert.throws(() => collectDefinitionChecks('zh', [title], [], markedMap), /定义引用未就绪/);
	assert.deepEqual(collectDefinitionChecks('zh', [title], [edit], markedMap), [{ site: 'zh', title, baseRevision: 12 }]);
	assert.throws(() => collectDefinitionChecks('zh', [title], [], new Map()), /定义引用未就绪/);
	const missing = new Map([ [title, { title, ns: 8, missing: true }] ]);
	assert.throws(() => collectDefinitionChecks('zh', [title], [], missing), /定义引用未就绪/);
	assert.throws(() => collectDefinitionChecks('zh', [title], [edit], missing), /定义引用未就绪/);
	assert.deepEqual(collectDefinitionChecks('zh', [title], [{ ...edit, baseRevision: null }], missing), [{ site: 'zh', title, baseRevision: null }]);
});
