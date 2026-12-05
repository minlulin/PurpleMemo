// Render a string with the search's matched words wrapped in <mark>.
//
// The span logic lives in `lib/highlight.ts` (pure, unit-tested); this is only
// the React shell. The class is the theme hook, so no colour is chosen here.

import { highlightText } from "../lib/highlight.ts";

interface HighlightedTextProps {
  text: string;
  terms: readonly string[];
}

export function HighlightedText({ text, terms }: HighlightedTextProps) {
  const segments = highlightText(text, terms);
  let offset = 0;
  return (
    <>
      {segments.map((segment) => {
        // Key on the segment's offset in the text, not its array index: the
        // segments are a stable split of one string, and the offset names where
        // each piece begins.
        const key = `${segment.match ? "match" : "plain"}-${offset}`;
        offset += segment.text.length;
        return segment.match ? (
          <mark className="search-highlight" key={key}>
            {segment.text}
          </mark>
        ) : (
          <span key={key}>{segment.text}</span>
        );
      })}
    </>
  );
}
