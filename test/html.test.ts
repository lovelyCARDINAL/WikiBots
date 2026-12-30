import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHtml, selectAll, selectOne, serializeHtml, textContent } from '#lib/wiki/html.ts';

test('HTML helpers retain parsed text, attributes and duplicate matches', () => {
	const root = parseHtml('<p><span id="item" data-idx="2">甲 &amp; <b>乙</b></span><span id="item">丙</span></p>');
	const matches = selectAll('span#item', root);
	assert.equal(matches.length, 2);
	assert.equal(textContent(matches), '甲 & 乙丙');
	assert.equal(selectOne('#item', root)?.attribs['data-idx'], '2');
	assert.equal(selectOne('#missing', root), null);
	assert.equal(serializeHtml(matches[0]), '甲 &amp; <b>乙</b>');
});

test('HTML helpers preserve HTML5 table normalization and scoped form queries', () => {
	const root = parseHtml('<input name="outside"><form id="edit"><textarea name="rules">a &lt; b\n&amp;</textarea>'
		+ '<select name="action"><option value="warn">Warn<option selected value="disallow">Disallow</select></form>'
		+ '<table id="notice"><tr><td>[[公告|标题]]</table>');
	const form = selectOne('#edit', root);
	assert.ok(form);
	assert.equal(selectAll('input', form).length, 0);
	assert.equal(textContent(selectAll('textarea', form)), 'a < b\n&');
	assert.equal(selectOne('option[selected]', form)?.attribs.value, 'disallow');
	const table = selectOne('#notice', root);
	assert.ok(table);
	assert.equal(serializeHtml(table), '<tbody><tr><td>[[公告|标题]]</td></tr></tbody>');
});
