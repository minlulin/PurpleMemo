// Quick-add parts: the reminder that a line was read, and the way to take a
// reading back.
//
// The hook parses the field's text and keeps only the parts the current form
// can act on (a task takes a day, a time and a repeat; an expense takes an
// amount). A dismissed part is not a chip any more, and its text goes back
// into the title, so it is saved as ordinary text exactly where the writer
// typed it. The field itself is never rewritten under the keyboard — only the
// saved title changes.

import { useMemo, useState } from "react";
import type { MessageKey } from "../lib/i18n.ts";
import {
  parseQuickAdd,
  type QuickAddPart,
  type QuickAddRepeat,
  restoreParsedPart,
} from "../lib/quickAdd.ts";
import { useT } from "./useTranslation.ts";

/** Which parsed parts a surface can act on. */
export type QuickAddContext = "capture" | "task" | "expense";

const KINDS: Record<QuickAddContext, readonly QuickAddPart["kind"][]> = {
  capture: ["due", "time", "repeat", "amount"],
  task: ["due", "time", "repeat"],
  expense: ["amount"],
};

export interface QuickAddState {
  /** The parts this surface acts on, in the order they appeared. */
  parts: QuickAddPart[];
  /** The line to save: the title, plus every part this surface will not use. */
  title: string;
  due: string | null;
  time: string | null;
  repeat: QuickAddRepeat | null;
  amount: number | null;
  dismiss: (part: QuickAddPart) => void;
  reset: () => void;
}

/** Parse `text` for one surface, with dismissed chips kept out of the parse. */
export function useQuickAdd(
  text: string,
  context: QuickAddContext,
): QuickAddState {
  const [dismissed, setDismissed] = useState<string[]>([]);
  const parsed = useMemo(() => parseQuickAdd(text), [text]);
  const keyOf = (part: QuickAddPart) => `${part.kind}:${part.text}`;
  const active = parsed.parts.filter(
    (part) =>
      KINDS[context].includes(part.kind) && !dismissed.includes(keyOf(part)),
  );
  const title = parsed.parts
    .filter((part) => !active.includes(part))
    .reduce(
      (current, part) => restoreParsedPart(current, part.text),
      parsed.title,
    );
  const field = (kind: QuickAddPart["kind"]) =>
    active.find((part) => part.kind === kind)?.value ?? null;
  return {
    parts: active,
    title,
    due: field("due") as string | null,
    time: field("time") as string | null,
    repeat: field("repeat") as QuickAddRepeat | null,
    amount: field("amount") as number | null,
    dismiss: (part) =>
      setDismissed((list) =>
        list.includes(keyOf(part)) ? list : [...list, keyOf(part)],
      ),
    reset: () => setDismissed([]),
  };
}

const PART_LABELS: Record<QuickAddPart["kind"], MessageKey> = {
  due: "capture.part.due",
  time: "capture.part.time",
  repeat: "capture.part.repeat",
  amount: "capture.part.amount",
};

/** The chip row under a quick-add field. Nothing parsed means no row at all. */
export function QuickAddChips({
  parts,
  onRemove,
}: {
  parts: QuickAddPart[];
  onRemove: (part: QuickAddPart) => void;
}) {
  const t = useT();
  if (parts.length === 0) return null;
  return (
    <div className="quick-add-chips">
      {parts.map((part) => (
        <button
          key={`${part.kind}:${part.text}`}
          type="button"
          className="quick-add-chip"
          title={part.text}
          aria-label={t("capture.part.remove", { value: part.text })}
          onClick={() => onRemove(part)}
        >
          <span className="quick-add-chip-label">
            {t(PART_LABELS[part.kind])}
          </span>
          <span>{part.text}</span>
          <span aria-hidden="true">×</span>
        </button>
      ))}
    </div>
  );
}
