import { describeLoginFailure, isRetryableReadError, isRetryableWriteTransportError } from '#lib/api/mediaWikiApi.ts';
import type { InterfaceSite } from './interface-deploy.ts';

// Only the backup deployment uses this shorter request budget.
export const INTERFACE_DEPLOY_ATTEMPTS = 3;

export interface SkippedInterfaceSite {
	site: InterfaceSite;
	reason: string;
}

export class InterfaceSiteUnavailableError extends Error {
	constructor(stage: string, error: unknown) {
		super(`${stage}：${describeLoginFailure(error).replace(/^Login request failed/u, 'API request failed')}`);
		this.name = 'InterfaceSiteUnavailableError';
	}
}

/** Only isolate transient wiki requests, not invalid plans, Git failures or revision conflicts. */
export async function interfaceSiteRequest<T>(stage: string, operation: () => Promise<T>): Promise<T> {
	try {
		return await operation();
	} catch (error) {
		if (!isRetryableReadError(error) && !isRetryableWriteTransportError(error)) {
			throw error;
		}
		throw new InterfaceSiteUnavailableError(stage, error);
	}
}

export async function runInterfaceSites<T>(sites: readonly InterfaceSite[], operation: (site: InterfaceSite) => Promise<T>) {
	const completed: T[] = [];
	const skipped: SkippedInterfaceSite[] = [];
	for (const site of sites) {
		try {
			completed.push(await operation(site));
		} catch (error) {
			if (!(error instanceof InterfaceSiteUnavailableError)) {
				throw error;
			}
			skipped.push({ site, reason: error.message });
			console.warn(`${site}：${error.message}，停止本站部署。`);
		}
	}
	return { completed, skipped };
}
