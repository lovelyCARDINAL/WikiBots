import { Fexios, FexiosError, FexiosErrorCodes } from 'fexios';
import { isRetryableReadError } from './mediaWikiApi.ts';
import { withRetry } from './retry.ts';

// Let Fexios handle HTTP errors before attempting to parse the response as JSON.
const http = new Fexios({
	timeout: 15_000,
	responseType: 'text',
	fetch: (input, init) => globalThis.fetch(input, init),
});

export function fetchJson<T>(
	url: string,
	attempts: number,
	label: string,
	decode: (data: unknown) => T,
	headers?: Record<string, string>,
): Promise<T> {
	return withRetry(async () => {
		const response = await http.get<string>(url, { headers });
		try {
			return decode(JSON.parse(response.data));
		} catch (error) {
			const detail = error instanceof SyntaxError ? 'invalid or empty JSON' : String(error);
			throw new FexiosError(FexiosErrorCodes.BODY_TRANSFORM_ERROR, detail, response, { cause: error });
		}
	}, attempts, label, isRetryableReadError);
}
