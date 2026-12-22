import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BotMediaWikiApi } from '#lib/api/mediaWikiApi.ts';
import { INTERFACE_DEPLOY_ATTEMPTS, interfaceSiteRequest, runInterfaceSites } from '#moegirl/lib/interface-deploy-site.ts';

function makeApi(fetch: typeof globalThis.fetch) {
	return new BotMediaWikiApi({
		baseURL: 'https://wiki.example.invalid/api.php',
		maxAttempts: INTERFACE_DEPLOY_ATTEMPTS,
		fexiosConfigs: { fetch },
	});
}

const sites = ['zh', 'commons'] as const;

for (const failed of sites) {
	test(`an unreadable ${failed} API is retried three times and does not prevent the other site`, async () => {
		const counts = { zh: 0, commons: 0 };
		const result = await runInterfaceSites(sites, async (site) => {
			const api = makeApi(() => {
				counts[site]++;
				return Promise.resolve(site === failed
					? new Response('<html>Service temporarily unavailable</html>', { status: 200, headers: { 'content-type': 'text/html' } })
					: Response.json({ query: { pages: [] } }));
			});
			await interfaceSiteRequest('读取现有页面', () => api.post({ prop: 'info' }, { retry: 10, retryDelay: 0, onRetry: () => {} }));
			return { site, edits: ['reviewed'] };
		});
		const healthy = failed === 'zh' ? 'commons' : 'zh';
		assert.deepEqual(counts, { [failed]: 3, [healthy]: 1 });
		assert.deepEqual(result.completed, [{ site: healthy, edits: ['reviewed'] }]);
		assert.equal(result.skipped.length, 1);
		assert.equal(result.skipped[0]?.site, failed);
		assert.match(result.skipped[0]?.reason ?? '', /Invalid JSON response/u);
		assert.doesNotMatch(result.skipped[0]?.reason ?? '', /Service temporarily unavailable/u);
	});
}

test('outage during publishing stops the failed site without discarding the healthy site', async () => {
	const requests: string[] = [];
	const result = await runInterfaceSites(sites, async (site) => {
		const api = makeApi((request) => {
			requests.push(`${site}:${String(request)}`);
			return Promise.resolve(site === 'zh' ? new Response('gateway', { status: 502 }) : Response.json({ edit: { result: 'Success' } }));
		});
		await interfaceSiteRequest('发布界面资源', () => api.post({ action: 'edit', title: 'Example', text: 'reviewed' }, { retryDelay: 0, onRetry: () => {} }));
		return site;
	});
	assert.deepEqual(result.completed, ['commons']);
	assert.equal(result.skipped[0]?.site, 'zh');
	assert.equal(requests.filter((request) => request.startsWith('zh:')).length, 3);
	assert.equal(requests.filter((request) => request.startsWith('commons:')).length, 1);
});

test('invalid plans and permission denial are not silently converted into site outages', async () => {
	const visited: string[] = [];
	await assert.rejects(runInterfaceSites(sites, (site) => {
		visited.push(site);
		return Promise.reject(new Error('基准版本已变'));
	}), /基准版本已变/u);
	assert.deepEqual(visited, ['zh']);
	const denied = makeApi(() => Promise.resolve(new Response('forbidden', { status: 403 })));
	await assert.rejects(runInterfaceSites(sites, () => interfaceSiteRequest('读取现有页面', () => denied.get({ prop: 'info' }, { retryDelay: 0, onRetry: () => {} }))));
});

test('both unavailable sites are reported separately and no site result is returned', async () => {
	const result = await runInterfaceSites(sites, async () => {
		const api = makeApi(() => Promise.resolve(new Response('gateway', { status: 503 })));
		await interfaceSiteRequest('读取现有页面', () => api.get({ prop: 'info' }, { retryDelay: 0, onRetry: () => {} }));
	});
	assert.deepEqual(result.completed, []);
	assert.deepEqual(result.skipped.map(({ site }) => site), [...sites]);
});
