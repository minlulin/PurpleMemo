// Settings → Journal & note prompts: the two editable lists the editors seed
// from.
//
// The section owns its own read and write, the way the water section does —
// the page only decides whether it is visible — so what it shows is always
// what is stored. A blank or duplicated prompt is refused with its reason
// instead of being written and silently ignored later.

import { useEffect, useState } from "react";
import { settingsRepo } from "../data/app.ts";
import { errText } from "../lib/errors.ts";
import {
  BUILT_IN_TEMPLATES,
  MAX_PROMPTS_PER_KIND,
  normalizePrompt,
  type TemplateKind,
  withoutPrompt,
  withPrompt,
} from "../lib/templates.ts";
import { EmptyState } from "./EmptyState.tsx";
import { HelpTip } from "./HelpTip.tsx";
import { useT } from "./useTranslation.ts";

const KINDS: readonly TemplateKind[] = ["journal", "note"];

/** Null is "never saved" (show the built-ins); an array is the saved list. */
type StoredLists = Record<TemplateKind, string[] | null>;

export function TemplatesSection({ hidden }: { hidden: boolean }) {
  const t = useT();
  const [stored, setStored] = useState<StoredLists | null>(null);
  const [drafts, setDrafts] = useState<Record<TemplateKind, string>>({
    journal: "",
    note: "",
  });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [journal, note] = await Promise.all([
          settingsRepo.getPrompts("journal"),
          settingsRepo.getPrompts("note"),
        ]);
        if (!cancelled) setStored({ journal, note });
      } catch (e) {
        if (!cancelled) setError(errText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** What the picker shows: the saved list, or the built-ins in this language. */
  const effective = (kind: TemplateKind): string[] => {
    const savedList = stored?.[kind];
    if (savedList !== null && savedList !== undefined) return savedList;
    return BUILT_IN_TEMPLATES[kind].map((key) => t(key));
  };

  const write = async (kind: TemplateKind, list: string[]) => {
    setError(null);
    setSaved(false);
    try {
      await settingsRepo.setPrompts(kind, list);
      setStored((current) => ({
        journal: current?.journal ?? null,
        note: current?.note ?? null,
        [kind]: list,
      }));
      setSaved(true);
    } catch (e) {
      setError(errText(e));
    }
  };

  const add = async (kind: TemplateKind) => {
    const text = drafts[kind];
    const list = effective(kind);
    const next = withPrompt(list, text);
    if (next === null) {
      // Say WHICH refusal it was: an empty prompt, a duplicate, a full list.
      setError(
        normalizePrompt(text) === null
          ? t("templates.invalid")
          : list.includes(text.trim())
            ? t("templates.duplicate")
            : t("templates.full", { max: MAX_PROMPTS_PER_KIND }),
      );
      return;
    }
    await write(kind, next);
    setDrafts((current) => ({ ...current, [kind]: "" }));
  };

  const remove = async (kind: TemplateKind, prompt: string) => {
    await write(kind, withoutPrompt(effective(kind), prompt));
  };

  return (
    <section className="settings-section" id="settings-prompts" hidden={hidden}>
      <div className="dash-card-head">
        <h3 className="settings-heading">{t("templates.settingsHeading")}</h3>
        <div className="dash-card-head-actions">
          {saved ? (
            <span className="badge badge-accent" role="status">
              {t("templates.saved")}
            </span>
          ) : null}
          <HelpTip text={t("templates.settingsHint")} />
        </div>
      </div>

      {error !== null && (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      )}

      {KINDS.map((kind) => {
        const list = effective(kind);
        const heading =
          kind === "journal"
            ? t("templates.pickJournal")
            : t("templates.pickNote");
        return (
          <div key={kind} className="prompt-list">
            <div className="dash-card-head">
              <h4 className="side-heading">{heading}</h4>
              <span className="badge">{list.length}</span>
            </div>
            {list.length === 0 ? (
              <EmptyState>{t("templates.empty")}</EmptyState>
            ) : (
              <ul className="budget-list">
                {list.map((prompt) => (
                  <li key={prompt} className="budget-row">
                    <span className="row-title">{prompt}</span>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      aria-label={t("templates.removeWhat", { prompt })}
                      onClick={() => void remove(kind, prompt)}
                    >
                      {t("templates.remove")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div className="editor-row">
              <input
                className="input"
                value={drafts[kind]}
                placeholder={t("templates.addPlaceholder")}
                aria-label={t("templates.add")}
                onChange={(e) => {
                  const value = e.target.value;
                  setDrafts((current) => ({ ...current, [kind]: value }));
                  setSaved(false);
                }}
              />
              <button
                type="button"
                className="btn"
                disabled={drafts[kind].trim() === ""}
                onClick={() => void add(kind)}
              >
                {t("templates.add")}
              </button>
            </div>
          </div>
        );
      })}
    </section>
  );
}
