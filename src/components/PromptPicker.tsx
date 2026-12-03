// The prompt row above a journal/note editor: the writer's saved prompts (or
// the built-in set), each a button that seeds the text.
//
// Deliberately presentational — the page owns the text it seeds, because the
// journal and the note editor each keep the draft and the save path. This
// component only lists what it is given and reports a pick.

import type { TemplateKind } from "../lib/templates.ts";
import { HelpTip } from "./HelpTip.tsx";
import { useT } from "./useTranslation.ts";

export function PromptPicker({
  kind,
  prompts,
  onPick,
}: {
  kind: TemplateKind;
  /** The prompts in the reader's language — already resolved by the page. */
  prompts: string[];
  onPick: (text: string) => void;
}) {
  const t = useT();
  if (prompts.length === 0) return null;
  return (
    <div className="prompt-picker">
      <div className="dash-card-head">
        <span className="editor-pane-label">
          {kind === "journal"
            ? t("templates.pickJournal")
            : t("templates.pickNote")}
        </span>
        <div className="dash-card-head-actions">
          <HelpTip text={t("templates.pickHint")} />
        </div>
      </div>
      <div className="row-actions">
        {prompts.map((prompt) => (
          <button
            key={prompt}
            type="button"
            className="btn btn-ghost"
            title={prompt}
            onClick={() => onPick(prompt)}
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}
