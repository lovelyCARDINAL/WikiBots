"""Classify the TypeScript caller's candidate fragments in one offline batch."""

import json
import sys

from cjclassifier import CJClassifier, CJLanguage
from cjclassifier.classifier import Results


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8")
    texts = json.load(sys.stdin)
    if not isinstance(texts, list) or not all(isinstance(text, str) for text in texts):
        raise ValueError("Expected an array of candidate strings")

    model = CJClassifier.load()
    results = Results()
    labels = []
    for text in texts:
        label = model.detect(text, results)
        if label.is_chinese() and results.total_scores[label] > results.total_scores[CJLanguage.JAPANESE]:
            # A close Hans/Hant score does not reduce the Chinese-vs-Japanese evidence.
            labels.append("zh-Hans" if label is CJLanguage.CHINESE_SIMPLIFIED else "zh-Hant")
        else:
            labels.append(None)
    json.dump(labels, sys.stdout, separators=(",", ":"))


if __name__ == "__main__":
    main()
