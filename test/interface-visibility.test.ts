import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planInterfaceTransclusionGuard } from '#moegirl/interface-visibility.ts';

test('interface transclusion guard only changes an existing comment and is idempotent', () => {
	const before = 'first\\.example\r\n# Existing comment\r\nsecond\\.example';
	const after = 'first\\.example\r\n# Existing comment<onlyinclude></onlyinclude>\r\nsecond\\.example';
	assert.deepEqual(planInterfaceTransclusionGuard(before), { status: 'edit', text: after });
	assert.deepEqual(planInterfaceTransclusionGuard(after), { status: 'unchanged' });
});

test('interface transclusion guard skips unrecognized formats and leaves guarded pages alone', () => {
	for (const content of ['first\\.example\nsecond\\.example', '# comment\n<onlyinclude>visible</onlyinclude>']) {
		assert.equal(planInterfaceTransclusionGuard(content).status, 'unsafe');
	}
	for (const content of ['', '<noinclude>Already excluded</noinclude>', '#REDIRECT [[Other page]]']) {
		assert.equal(planInterfaceTransclusionGuard(content).status, 'unchanged');
	}
});

test('interface transclusion guard uses the first indented configuration comment', () => {
	const before = ' # Synced from zh\n# Syntax\nexample\\.org';
	const after = ' # Synced from zh<onlyinclude></onlyinclude>\n# Syntax\nexample\\.org';
	assert.deepEqual(planInterfaceTransclusionGuard(before), { status: 'edit', text: after });
	assert.deepEqual(planInterfaceTransclusionGuard(after), { status: 'unchanged' });
});

test('interface transclusion guard accepts comments without spaces and preserves the pre wrapper', () => {
	const before = ' #请保留本行<pre>\n#请在下面填写正则\n^https://example\\.org/\n#请保留本行</pre>';
	const after = ' #请保留本行<pre>\n#请在下面填写正则<onlyinclude></onlyinclude>\n^https://example\\.org/\n#请保留本行</pre>';
	assert.deepEqual(planInterfaceTransclusionGuard(before), { status: 'edit', text: after });
	assert.deepEqual(planInterfaceTransclusionGuard(after), { status: 'unchanged' });
});
