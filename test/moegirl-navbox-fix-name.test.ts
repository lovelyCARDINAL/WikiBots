import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaWikiApi } from 'wiki-saikou';
import { discoverMoegirlNavboxPages, planMoegirlNavboxName } from '#moegirl/lib/navbox-fix-name.ts';

test('edits only the selected Navbox name and preserves spacing and comments', () => {
	const content = '{{Infobox|name=OldName}}{{Navbox| name = OldName <!--keep--> \n|title=Demo}}';
	assert.deepEqual(planMoegirlNavboxName(content, 'Template:NewName'), {
		text: '{{Infobox|name=OldName}}{{Navbox| name = NewName <!--keep--> \n|title=Demo}}',
		count: 1,
	});
	assert.equal(planMoegirlNavboxName('{{#invoke:Nav|render|name=OldName}}', 'Template:NewName')?.text,
		'{{#invoke:Nav|render|name=NewName}}');
	assert.equal(planMoegirlNavboxName('{{大家族模板|name=OldName}}', 'Template:NewName')?.text,
		'{{大家族模板|name=NewName}}');
});

test('does not rewrite dynamic names or a matching normalized title', () => {
	for (const content of [
		'{{Navbox|name={{{name|Old}}}}}',
		'{{Navbox|name={{PAGENAME}}}}',
		'{{Navbox|name=[[Old]]}}',
		'{{Navbox|name=new_name}}',
	]) {
		assert.equal(planMoegirlNavboxName(content, 'Template:New name'), undefined, content);
	}
});

test('fixes all Navboxes on a template page in one edit', () => {
	const content = '{{Navbox|name=Old}}{{Infobox|name=Keep}}{{Navbox|name=Other}}{{Navbox|name={{PAGENAME}}}}';
	assert.deepEqual(planMoegirlNavboxName(content, 'Template:NewName'), {
		text: '{{Navbox|name=NewName}}{{Infobox|name=Keep}}{{Navbox|name=NewName}}{{Navbox|name={{PAGENAME}}}}',
		count: 2,
	});
});

test('removes earlier names and fixes only the last effective literal', () => {
	assert.equal(planMoegirlNavboxName('{{Navbox|name=First|title=Keep|name=Second| name = Third <!--keep-->}}', 'Template:NewName')?.text,
		'{{Navbox|title=Keep| name = NewName <!--keep-->}}');
	assert.equal(planMoegirlNavboxName('{{Navbox|name=Old|name=NewName}}', 'Template:NewName')?.text, '{{Navbox|name=NewName}}');
	assert.equal(planMoegirlNavboxName('{{Navbox|name=Old|name={{{name|Other}}}}}', 'Template:NewName')?.text,
		'{{Navbox|name={{{name|Other}}}}}');
	assert.equal(planMoegirlNavboxName('{{Navbox|name=Old|name=}}', 'Template:NewName')?.text, '{{Navbox|name=}}');
});

test('paginates every search, forwards all continuation fields and deduplicates page IDs', async () => {
	const calls: Array<Record<string, unknown>> = [];
	const offsets = new Map<string, number>();
	const api = {
		post: (params: Record<string, unknown>) => {
			calls.push(params);
			const search = String(params.srsearch);
			const id = offsets.get(search) ?? offsets.size + 2;
			if (!params.sroffset) {
				offsets.set(search, id);
				return Promise.resolve({ data: {
					query: { search: [{ title: 'Template:Common', pageid: 1 }] },
					'continue': { sroffset: 1, 'continue': '-||' },
				} });
			}
			assert.equal(params.continue, '-||');
			return Promise.resolve({ data: { query: { search: [
				{ title: 'Template:Common', pageid: 1 },
				{ title: 'Template:Next', pageid: id },
				{ title: 'Template:Sandbox/example', pageid: 15 },
				{ title: 'Template:Test/doc', pageid: 16 },
			] } } });
		},
	} as unknown as MediaWikiApi;
	assert.deepEqual(await discoverMoegirlNavboxPages(api), [1, 2, 3, 4]);
	assert.equal(calls.length, 6);
	assert.equal(new Set(calls.map(({ srsearch }) => srsearch)).size, 3);
});
