// Match highlighting for search results.
//
// The search matches folded text: NFC, lower case, and Latin diacritics
// removed (`foldChar`). Highlighting has to agree with it, or a result can be
// found by a term the UI then declines to mark. It also has to respect
// grapheme clusters: Burmese writes a syllable as one cluster, and slicing
// `မြို့` after its base consonant would show a broken word.
//
// The approach is to fold the text one grapheme at a time while remembering
// which original cluster each folded code unit belongs to, find the term in
// that folded string, then map the hit back to whole clusters. A hit may only
// START on a cluster boundary and where the previous character is not a word
// character — that is what stops `မြို့` from being marked inside
// `ရန်ကုန်မြို့`, the mid-compound false positive the FTS tokenizer fix
// removed. The end is snapped to the next cluster boundary, so no match can
// split a cluster even when the term ends in the middle of one.

import { foldChar, normalizeTerm } from "./searchContract.ts";

/** One piece of the text: plain, or a matched span. */
export interface HighlightSegment {
  text: string;
  match: boolean;
}

interface Cluster {
  /** Offset of the cluster in the original string. */
  start: number;
  /** End offset of the cluster in the original string. */
  end: number;
  /** Folded spelling, used for the search. */
  folded: string;
}

/** A character that keeps a word together: letters, numbers and marks. */
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

function clustersOf(text: string): Cluster[] {
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const clusters: Cluster[] = [];
  for (const { segment, index } of segmenter.segment(text)) {
    clusters.push({
      start: index,
      end: index + segment.length,
      folded: [...segment].map((ch) => foldChar(ch)).join(""),
    });
  }
  return clusters;
}

/**
 * The spans of `text` that answer `terms`, in original offsets.
 *
 * Terms are the plain words of the query. A term that is only punctuation has
 * nothing to mark and is skipped. Overlapping spans are merged, so the caller
 * never has to reason about two `<mark>`s over one character.
 */
export function highlightSpans(
  text: string,
  terms: readonly string[],
): Array<{ start: number; end: number }> {
  if (text.length === 0) return [];
  const wanted = terms
    .map((term) => normalizeTerm(term))
    .map((term) => [...term].map((ch) => foldChar(ch)).join(""))
    .filter((term) => term.replace(/[^\p{L}\p{N}\p{M}]/gu, "").length > 0);
  if (wanted.length === 0) return [];

  const clusters = clustersOf(text);
  // `folded` is the concatenation of every cluster's folded spelling; `owner`
  // maps each of its code units back to the cluster that produced it.
  let folded = "";
  const owner: number[] = [];
  clusters.forEach((cluster, index) => {
    folded += cluster.folded;
    for (let i = 0; i < cluster.folded.length; i += 1) owner.push(index);
  });
  const clusterStart = new Set<number>();
  let offset = 0;
  for (const cluster of clusters) {
    clusterStart.add(offset);
    offset += cluster.folded.length;
  }

  const spans: Array<{ start: number; end: number }> = [];
  for (const term of wanted) {
    let from = 0;
    while (from <= folded.length - term.length) {
      const hit = folded.indexOf(term, from);
      if (hit === -1) break;
      from = hit + 1;
      // Start on a whole cluster and on a word boundary: no mid-compound hit.
      if (!clusterStart.has(hit)) continue;
      if (hit > 0 && WORD_CHAR.test(folded.charAt(hit - 1))) continue;
      // Snap the end forward to the next cluster boundary, so a term ending
      // inside a cluster still marks the whole cluster.
      const endCluster = owner[hit + term.length - 1];
      if (endCluster === undefined) continue;
      const endOffset = clusters[endCluster]?.end;
      const startCluster = owner[hit];
      const startOffset = clusters[startCluster ?? 0]?.start;
      if (endOffset === undefined || startOffset === undefined) continue;
      // The mark must be a whole word: a term that ends inside a longer word
      // (`cat` in `category`) is left unmarked, matching the "mark whole
      // words" rule. The check reads the original text, so a cluster's trailing
      // mark still counts as part of the word.
      if (endOffset < text.length && WORD_CHAR.test(text.charAt(endOffset))) {
        continue;
      }
      spans.push({ start: startOffset, end: endOffset });
    }
  }

  if (spans.length === 0) return [];
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/**
 * Split `text` into plain and matched pieces, ready for a `<mark>`.
 *
 * Adjacent pieces are never returned: a zero-length or duplicated span would
 * render an empty mark, so the merge in {@link highlightSpans} is what makes
 * this safe to map directly.
 */
export function highlightText(
  text: string,
  terms: readonly string[],
): HighlightSegment[] {
  const spans = highlightSpans(text, terms);
  if (spans.length === 0) return [{ text, match: false }];
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ text: text.slice(cursor, span.start), match: false });
    }
    segments.push({ text: text.slice(span.start, span.end), match: true });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), match: false });
  }
  return segments;
}
