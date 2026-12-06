/** Match the report's accepted character ranges in one pass over the title. */
export function hasAllowedDisplayTitleCharacters(value: string): boolean {
	if (!value) {
		return false;
	}
	for (const character of value) {
		// The string iterator emits a pair for a supplementary code point, but not for an unpaired surrogate.
		if (character.length === 2) {
			continue;
		}
		const unit = character.charCodeAt(0);
		if (!(unit >= 0x0020 && unit <= 0x3fff || unit >= 0xff01)) {
			return false;
		}
	}
	return true;
}
