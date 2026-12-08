import { readFile } from 'node:fs/promises';
import path from 'node:path';

export function readDataBytes(name: string): Promise<Buffer> {
	return readFile(path.join(import.meta.dirname, '../../data', name));
}

async function readData(name: string): Promise<string> {
	return (await readDataBytes(name)).toString('utf8');
}

export default readData;
