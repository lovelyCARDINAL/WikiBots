import { readFile } from 'node:fs/promises';
import path from 'node:path';

function readData(name: string): Promise<string> {
	const filePath = path.join(import.meta.dirname, '../../data', name);
	return readFile(filePath, 'utf8');
}

export default readData;
