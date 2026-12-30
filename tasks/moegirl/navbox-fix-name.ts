import { createAndLogin } from '#lib/api/createApi.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import { runTask } from '#lib/runtime/runTask.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { getNavboxNameContinuation, processNavboxNameBatches } from '#lib/wiki/navbox-name-continuation.ts';
import { applyMoegirlNavboxBatch, discoverMoegirlNavboxPages } from './lib/navbox-fix-name.ts';

await runTask('Navbox/fixName', async () => {
	const continuation = getNavboxNameContinuation();
	const api = await createAndLogin('zh', 'ibot');

	const discover = () => discoverMoegirlNavboxPages(api);
	const apply = (pageids: string | number[]) => applyMoegirlNavboxBatch(api, pageids);
	if (continuation) {
		await processNavboxNameBatches(continuation, discover, apply);
	} else {
		await mapLimit(splitAndJoin(await discover(), 500), 5, (pageIds) => apply(pageIds));
	}
});
