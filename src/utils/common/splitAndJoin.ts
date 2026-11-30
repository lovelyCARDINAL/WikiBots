function splitAndJoin(list: (string | number)[], chunkSize: number): string[] {
	if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
		throw new RangeError('chunkSize must be a positive integer');
	}
	const chunks: string[] = [];
	for (let i = 0; i < list.length; i += chunkSize) {
		const chunk = list.slice(i, i + chunkSize);
		const joinedChunk = chunk.join('|').replaceAll(' ', '_');
		chunks.push(joinedChunk);
	}
	return chunks;
}

export default splitAndJoin;
