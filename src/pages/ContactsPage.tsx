// P3e Address book page: contacts with phone/email/other channels
// (primary flag + order), tags, addresses and birthdays (full date or
// month-day). Talks only to the contacts repo from the composition root

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmButton } from "../components/ConfirmButton.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { EmptyState } from "../components/EmptyState.tsx";
import { ImportDialog } from "../components/ImportDialog.tsx";
import {
  IconCalendar,
  IconContacts,
  IconCopy,
  IconEdit,
  IconSearch,
  IconTrash,
  IconUpload,
} from "../components/icons.tsx";
import { LinksSection } from "../components/LinksSection.tsx";
import {
  ListDeleteConfirm,
  useListKeyboard,
} from "../components/ListKeyboard.tsx";
import { LoadErrorBanner } from "../components/LoadErrorBanner.tsx";
import { LoadMore } from "../components/LoadMore.tsx";
import { Skeleton } from "../components/Skeleton.tsx";
import { useToast } from "../components/Toast.tsx";
import { useLocale, usePlural, useT } from "../components/useTranslation.ts";
import { contactsRepo, insertImportedContacts } from "../data/app.ts";
import {
  type ContactDuplicateGroup,
  findContactDuplicateGroups,
} from "../lib/contactDuplicates.ts";
import { parseContactsFile } from "../lib/contactImport.ts";
import {
  birthdayLabel,
  contactInitial,
  normalizeMonthDay,
} from "../lib/contacts.ts";
import { readImportFile } from "../lib/csv.ts";
import { isValidISODate } from "../lib/dates.ts";
import { errText } from "../lib/errors.ts";
import type { MessageKey } from "../lib/i18n.ts";
import { createLoadGuard } from "../lib/loads.ts";
import { LIST_PAGE_SIZE, moreRows } from "../lib/paging.ts";
import { SEARCH_DEBOUNCE_MS } from "../lib/searchContract.ts";
import type {
  ContactChannelKind,
  ContactChannelRow,
  ContactRow,
  LinkableEntity,
} from "../lib/types.ts";

type BirthdayMode = "none" | "date" | "monthday";

/**
 * The template CSV the import dialog hands out: the exact header the mapper
 * reads, plus one example row whose quoted address shows how to keep a comma
 * inside a cell.
 */
const CONTACTS_TEMPLATE_CSV =
  "name,phones,emails,others,address,birthday,notes,tags\n" +
  'Mary Jones,+95 9 123 456;+95 9 777 888,mary@example.com,Telegram @mary,"12 Market Road, Yangon",1990-04-18,Met at the market,friends;supplier\n';

function modeOf(birthday: string | null): BirthdayMode {
  if (birthday === null || birthday.length === 0) return "none";
  return birthday.length >= 10 ? "date" : "monthday";
}

const CHANNEL_KINDS: { key: ContactChannelKind; labelKey: MessageKey }[] = [
  { key: "phone", labelKey: "contacts.channelKind.phone" },
  { key: "email", labelKey: "contacts.channelKind.email" },
  { key: "other", labelKey: "contacts.channelKind.other" },
];

/**
 * Stable per-name avatar colour. FNV-ish over the characters, so the same
 * contact keeps the same swatch across sessions and machines.
 */
function avatarClass(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return `contact-avatar contact-avatar-gradient is-g${hash % 5}`;
}

/** `Job title · Organisation`, from whichever of the two the contact has. */
function roleLine(contact: ContactRow): string {
  return [contact.title, contact.org]
    .map((part) => (part ?? "").trim())
    .filter((part) => part !== "")
    .join(" · ");
}

/**
 * An imported photo when the contact has one, the name's initial otherwise.
 *
 * The photo is either a `data:` URI or an http(s) URL (schema v16); a broken
 * URL fails silently back to the initial, because an avatar is decoration and
 * the address book must not require a network. `failedSrc` is keyed to the
 * source string, so choosing another contact — or a newer photo — retries
 * instead of staying broken forever.
 */
function ContactAvatar({ contact }: { contact: ContactRow }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const photo = contact.photo?.trim() ?? "";
  if (photo === "" || failedSrc === photo) {
    return (
      <span className={avatarClass(contact.name)}>
        {contactInitial(contact.name)}
      </span>
    );
  }
  return (
    <img
      className="contact-avatar is-photo"
      src={photo}
      alt=""
      onError={() => setFailedSrc(photo)}
    />
  );
}

interface ContactsPageProps {
  /**
   * The contact to open on arrival, from a relationship click.
   *
   * This page already loads its detail pane BY ID rather than from the loaded
   * list, so arriving at one contact needs no filter juggling — it works even
   * when the search box would have hidden that row.
   */
  focusId: number | null;
  focusToken?: number;
  onOpenEntity: (entity: LinkableEntity) => void;
}

export default function ContactsPage(p: ContactsPageProps) {
  const t = useT();
  const locale = useLocale();
  const plural = usePlural();
  const toast = useToast();
  const [contacts, setContacts] = useState<ContactRow[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [focusMissing, setFocusMissing] = useState(false);
  /** The contact the Delete key asked about; the question above the list. */
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null);
  /** Checked rows for bulk trash / merge (owner request, 2026-12-15). */
  const [checkedIds, setCheckedIds] = useState<ReadonlySet<number>>(new Set());
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeCandidates, setMergeCandidates] = useState<ContactRow[]>([]);
  const [mergeSource, setMergeSource] = useState<"checked" | "duplicates">(
    "checked",
  );
  const [duplicateOpen, setDuplicateOpen] = useState(false);
  const [duplicateGroups, setDuplicateGroups] = useState<
    ContactDuplicateGroup[]
  >([]);
  const [duplicatesError, setDuplicatesError] = useState<string | null>(null);
  const [duplicatesLoading, setDuplicatesLoading] = useState(false);
  const findingDuplicatesRef = useRef(false);
  const mergingRef = useRef(false);
  const [merging, setMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const [survivorId, setSurvivorId] = useState<number | null>(null);
  const [detail, setDetail] = useState<{
    contact: ContactRow | undefined;
    channels: ContactChannelRow[];
    tags: string[];
  } | null>(null);
  const [search, setSearch] = useState("");
  /** The debounced query the read uses; `search` is what the box shows. */
  const [query, setQuery] = useState("");
  /** Bounded browse read (audit M8): grown by "Show more", never a hidden row. */
  const [limit, setLimit] = useState(LIST_PAGE_SIZE);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [newName, setNewName] = useState("");
  /**
   * `savingRef` is the authoritative add-contact guard and the state is what
   * the button reads — the pinned money-form shape (review P3-6): a double
   * submit would create two contacts, and no layer below the UI can tell a
   * retry from a second click.
   */
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [birthdayError, setBirthdayError] = useState<string | null>(null);
  const [edit, setEdit] = useState({
    name: "",
    address: "",
    /** Schema v16 fields; a vCard import fills them, the form edits them. */
    org: "",
    title: "",
    nickname: "",
    mode: "none" as BirthdayMode,
    birthday: "",
    notes: "",
  });
  const [channelDraft, setChannelDraft] = useState({
    kind: "phone" as ContactChannelKind,
    value: "",
    primary: false,
  });
  const [newTag, setNewTag] = useState("");
  /**
   * Row action in flight — TasksPage's per-row flag, for the two channel/tag
   * writes that are not behind `ConfirmButton` (submit-guards B: `makePrimary`
   * and `removeTag` are plain buttons, so nothing but this stops a second
   * click re-issuing the same write while the first is still travelling).
   */
  const [busyRow, setBusyRow] = useState<string | null>(null);
  /** Guards the detail pane against an out-of-order select. */
  const detailGuard = useMemo(() => createLoadGuard(), []);
  /**
   * Mirror of `selectedId` for code that must read the selection *after* an
   * `await` — the focus effect and the write handlers' post-write refresh.
   *
   * It is a ref rather than state on purpose: `selectedId` in a dependency list
   * re-runs the focus effect on every selection change (B1), and a handler's
   * closure keeps the selection of the render it was created in (B2). Reading
   * the ref gives the selection as it is now, without re-rendering anything.
   */
  const selectedIdRef = useRef<number | null>(null);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const reload = useCallback(async () => {
    setLoadFailed(false);
    try {
      // The search runs in SQL over the whole table, so a bounded page still
      // searches every contact (audit M8) — a filter over the loaded page
      // would report "no match" for a contact on a later page.
      setContacts(
        query.length > 0
          ? await contactsRepo.searchContactsIn(query, limit)
          : await contactsRepo.listContacts(limit),
      );
      setError(null);
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [limit, query]);

  /**
   * Refresh the open contact.
   *
   * `repopulateForm` is the whole point. The channel and tag
   * actions all refresh the detail, but the row they read back has the
   * *stored* name/address/birthday/notes — so repopulating the edit form from it
   * silently threw away whatever the user had typed. Only selecting a different
   * contact (or a save, where the form already holds what was written) may
   * overwrite the form.
   */
  const reloadDetail = useCallback(
    async (id: number | null, repopulateForm: boolean) => {
      if (id === null) {
        setDetail(null);
        return;
      }
      // Clicking contact A then B can resolve in the other order, which left A's
      // detail rendered under B.
      const token = detailGuard.begin();
      try {
        const d = await contactsRepo.getContactDetail(id);
        if (!detailGuard.isCurrent(token)) return;
        setDetail(d);
        if (d.contact && repopulateForm) {
          setEdit({
            name: d.contact.name,
            address: d.contact.address,
            org: d.contact.org ?? "",
            title: d.contact.title ?? "",
            nickname: d.contact.nickname ?? "",
            mode: modeOf(d.contact.birthday),
            birthday: d.contact.birthday ?? "",
            notes: d.contact.notes,
          });
        }
        setError(null);
      } catch (e) {
        if (detailGuard.isCurrent(token)) setError(errText(e));
      }
    },
    [detailGuard],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  // One debounced query for the read: typing must not fire a search per key.
  useEffect(() => {
    const timer = window.setTimeout(
      () => setQuery(search.trim()),
      SEARCH_DEBOUNCE_MS,
    );
    return () => window.clearTimeout(timer);
  }, [search]);

  const select = async (id: number) => {
    setSelectedId(id);
    setBirthdayError(null);
    // A different contact: the old form's unsaved edits are deliberately gone.
    await reloadDetail(id, true);
  };

  /**
   * Refresh the open contact after a write (B2).
   *
   * Every write handler awaits its IPC call before it refreshes, and the list
   * stays clickable while that runs — so the user can select a different
   * contact in the window. That `select` loads the new contact's detail, and a
   * refresh of the *old* id started afterwards carries a newer token, so it
   * wins `detailGuard` and puts the previous contact back in the pane. For a
   * save it is worse: `repopulateForm` refills the edit form with the old
   * contact's stored values while the sidebar highlights the new one, so the
   * next Save writes A's fields onto B.
   *
   * A switch during the write is the newer intent, so it invalidates the
   * in-flight write's refresh rather than racing it: the switched-to contact
   * has already been loaded by `select`, and there is nothing of the old
   * contact left to display.
   */
  const refreshAfterWrite = async (
    id: number,
    repopulateForm: boolean,
  ): Promise<void> => {
    if (selectedIdRef.current !== id) return;
    await reloadDetail(id, repopulateForm);
  };

  /**
   * Arrive at one exact contact.
   *
   * The detail pane loads by id, so this is the same path a click in the list
   * takes — no filter or search is cleared, because neither of them keeps a row
   * out of the pane. A contact that is gone says so instead of rendering an
   * empty pane that looks like a broken link.
   *
   * `select` is deliberately not a dependency: it is re-created every render, so
   * including it would re-run this effect on every keystroke anywhere. The
   * focus token also makes a repeated jump to this same contact intentional.
   *
   * `selectedId` is not a dependency either (B1): `App` keeps `focusId` until
   * navigation clears it, so an effect keyed on the selection re-ran on every
   * click — saw `selectedId !== focusId` — and selected the focus target again,
   * snapping the page back to the contact it had arrived at. The current
   * selection is read from `selectedIdRef`, which does not re-run anything,
   * and the effect now runs once per jump (the detail used to be fetched twice
   * on arrival: select → `selectedId` changed → the effect re-ran →
   * `reloadDetail`).
   */
  // biome-ignore lint/correctness/useExhaustiveDependencies: select is recreated per render
  useEffect(() => {
    const focusId = p.focusId;
    if (focusId === null) return;
    let cancelled = false;
    (async () => {
      try {
        const found = await contactsRepo.getContact(focusId);
        if (cancelled) return;
        if (!found) {
          // The empty state below already says this, once (B11): the error
          // banner used to carry the same catalogue sentence beside it, so a
          // deleted contact was announced twice.
          setFocusMissing(true);
          return;
        }
        setFocusMissing(false);
        if (selectedIdRef.current === focusId) {
          await reloadDetail(focusId, false);
        } else {
          await select(focusId);
        }
      } catch (e) {
        if (!cancelled) setError(errText(e));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [p.focusId, p.focusToken, reloadDetail]);

  const addContact = async () => {
    if (savingRef.current) return;
    const trimmed = newName.trim();
    if (trimmed.length === 0) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const id = await contactsRepo.createContact({ name: trimmed });
      setNewName("");
      await reload();
      await select(id);
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const removeContact = async (id: number) => {
    try {
      await contactsRepo.deleteContact(id);
      // Only the open contact closing empties the pane: the Delete key
      // can ask about a contact that is not the one being edited.
      if (selectedIdRef.current === id) {
        setSelectedId(null);
        setDetail(null);
      }
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const toggleChecked = (id: number) => {
    setCheckedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const trashChecked = async () => {
    const ids = [...checkedIds];
    try {
      await contactsRepo.deleteContacts(ids);
      if (
        selectedIdRef.current !== null &&
        checkedIds.has(selectedIdRef.current)
      ) {
        setSelectedId(null);
        setDetail(null);
      }
      setCheckedIds(new Set());
      toast.success(t("contacts.trashedMany", { count: ids.length }));
      await reload();
    } catch (e) {
      setError(errText(e));
    }
  };

  const checkedContacts = contacts.filter((c) => checkedIds.has(c.id));

  const loadDuplicateGroups = async () => {
    if (findingDuplicatesRef.current) return;
    findingDuplicatesRef.current = true;
    setDuplicatesLoading(true);
    setDuplicatesError(null);
    try {
      const [allContacts, allChannels] = await Promise.all([
        contactsRepo.listContacts(),
        contactsRepo.listAllChannels(),
      ]);
      setDuplicateGroups(findContactDuplicateGroups(allContacts, allChannels));
    } catch (e) {
      setDuplicatesError(errText(e));
    } finally {
      findingDuplicatesRef.current = false;
      setDuplicatesLoading(false);
    }
  };

  const openDuplicateFinder = async () => {
    setDuplicateOpen(true);
    await loadDuplicateGroups();
  };

  const openGroupMerge = (group: ContactDuplicateGroup) => {
    if (group.contacts.length < 2) return;
    setMergeError(null);
    setMergeSource("duplicates");
    setMergeCandidates(group.contacts);
    setSurvivorId(group.contacts[0]?.id ?? null);
    setDuplicateOpen(false);
    setMergeOpen(true);
  };

  const closeMerge = () => {
    if (mergingRef.current) return;
    setMergeOpen(false);
    setMergeError(null);
    if (mergeSource === "duplicates") setDuplicateOpen(true);
  };

  const openMerge = () => {
    if (checkedContacts.length < 2) return;
    // The open contact is the natural survivor; otherwise the first checked.
    setMergeError(null);
    setMergeSource("checked");
    setMergeCandidates(checkedContacts);
    setSurvivorId(
      checkedIds.has(selectedIdRef.current ?? -1)
        ? selectedIdRef.current
        : (checkedContacts[0]?.id ?? null),
    );
    setMergeOpen(true);
  };

  const doMerge = async () => {
    if (mergingRef.current) return;
    if (survivorId === null || mergeCandidates.length < 2) return;
    const survivor = mergeCandidates.find((c) => c.id === survivorId);
    if (!survivor) return;
    const loserIds = mergeCandidates
      .filter((c) => c.id !== survivorId)
      .map((c) => c.id);
    if (loserIds.length === 0) return;
    mergingRef.current = true;
    setMerging(true);
    try {
      await contactsRepo.mergeContacts(survivorId, loserIds);
      setMergeOpen(false);
      setMergeError(null);
      setCheckedIds(new Set());
      toast.success(
        mergeCandidates.length > 2
          ? t("contacts.mergedMany", {
              name: survivor.name,
              count: mergeCandidates.length,
            })
          : t("contacts.merged", { name: survivor.name }),
      );
      await reload();
      await select(survivorId);
      if (mergeSource === "duplicates") {
        setDuplicateOpen(true);
        await loadDuplicateGroups();
      }
    } catch (e) {
      setMergeError(errText(e));
    } finally {
      mergingRef.current = false;
      setMerging(false);
    }
  };

  /** Resolve the birthday field from the mode + raw input; null clears it. */
  const resolveBirthday = (): {
    value: string | null;
    error: string | null;
  } => {
    if (edit.mode === "none") return { value: null, error: null };
    const raw = edit.birthday.trim();
    if (raw.length === 0) return { value: null, error: null };
    if (edit.mode === "date") {
      if (!isValidISODate(raw))
        return { value: null, error: t("contacts.birthdayInvalidDate") };
      return { value: raw, error: null };
    }
    const normalized = normalizeMonthDay(raw);
    if (normalized === null)
      return {
        value: null,
        error: t("contacts.birthdayInvalidMonthDay"),
      };
    return { value: normalized, error: null };
  };

  const saveContact = async () => {
    // The page-level submit guard, shared with `addContact` — the same shape
    // BusinessPage's `saveEdit` takes. A second click before React re-renders
    // would book the same update twice, plus a second list reload.
    if (savingRef.current) return;
    const id = selectedIdRef.current;
    if (id === null || edit.name.trim().length === 0) return;
    const birthday = resolveBirthday();
    setBirthdayError(birthday.error);
    if (birthday.error !== null) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await contactsRepo.updateContact(id, {
        name: edit.name.trim(),
        address: edit.address.trim(),
        org: edit.org.trim(),
        title: edit.title.trim(),
        nickname: edit.nickname.trim(),
        birthday: birthday.value,
        notes: edit.notes,
      });
      await reload();
      // A save may repopulate: the form already holds exactly what was
      // written, so this only normalises the trimmed values back into it.
      await refreshAfterWrite(id, true);
    } catch (e) {
      setError(errText(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const addingChannelRef = useRef(false);
  const [addingChannel, setAddingChannel] = useState(false);
  const addChannel = async () => {
    if (addingChannelRef.current) return;
    const value = channelDraft.value.trim();
    const id = selectedIdRef.current;
    if (id === null || value.length === 0) return;
    addingChannelRef.current = true;
    setAddingChannel(true);
    try {
      await contactsRepo.addChannel({
        contactId: id,
        kind: channelDraft.kind,
        value,
        isPrimary: channelDraft.primary,
      });
      setChannelDraft({ kind: "phone", value: "", primary: false });
      await refreshAfterWrite(id, false);
    } catch (e) {
      setError(errText(e));
    } finally {
      addingChannelRef.current = false;
      setAddingChannel(false);
    }
  };

  const makePrimary = async (channelId: number) => {
    if (busyRow !== null) return;
    const id = selectedIdRef.current;
    if (id === null) return;
    setBusyRow(`channel:${channelId}`);
    try {
      await contactsRepo.setPrimaryChannel(id, channelId);
      await refreshAfterWrite(id, false);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  const removeChannel = async (channelId: number) => {
    const id = selectedIdRef.current;
    if (id === null) return;
    try {
      await contactsRepo.deleteChannel(channelId);
      await refreshAfterWrite(id, false);
    } catch (e) {
      setError(errText(e));
    }
  };

  const addingTagRef = useRef(false);
  const [addingTag, setAddingTag] = useState(false);
  const addTag = async () => {
    if (addingTagRef.current) return;
    const tag = newTag.trim();
    const id = selectedIdRef.current;
    if (id === null || tag.length === 0) return;
    addingTagRef.current = true;
    setAddingTag(true);
    try {
      await contactsRepo.addTag(id, tag);
      setNewTag("");
      await refreshAfterWrite(id, false);
    } catch (e) {
      setError(errText(e));
    } finally {
      addingTagRef.current = false;
      setAddingTag(false);
    }
  };

  const removeTag = async (tag: string) => {
    if (busyRow !== null) return;
    const id = selectedIdRef.current;
    if (id === null) return;
    setBusyRow(`tag:${tag}`);
    try {
      await contactsRepo.removeTag(id, tag);
      await refreshAfterWrite(id, false);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusyRow(null);
    }
  };

  const visible = contacts;
  const selectedContact = detail?.contact ?? null;

  // List keys: ↑/↓ and j/k move the cursor without opening anything —
  // the detail pane keeps its contact until Enter, which opens the
  // cursor contact exactly as clicking its row does. Contacts have no
  // done idea, so Space is a no-op here. Delete asks first, always.
  const contactIds = useMemo(() => contacts.map((c) => c.id), [contacts]);
  const { cursorId, setCursorId } = useListKeyboard({
    ids: contactIds,
    onOpen: (id) => void select(id),
    onDeleteRequest: (id) => setPendingDeleteId(id),
    confirmOpen: pendingDeleteId !== null,
    onCancelDelete: () => setPendingDeleteId(null),
  });
  const pendingDeleteContact =
    contacts.find((c) => c.id === pendingDeleteId) ?? null;

  const channelKindLabel = (kind: ContactChannelKind): string => {
    const entry = CHANNEL_KINDS.find((k) => k.key === kind);
    return entry ? t(entry.labelKey) : kind;
  };

  const duplicateChannelPreview = (
    group: ContactDuplicateGroup,
    contactId: number,
  ): string =>
    group.channels
      .filter((channel) => channel.contact_id === contactId)
      .slice(0, 2)
      .map((channel) => channel.value)
      .join(" · ");

  return (
    <div className="budget-page">
      <header className="page-header">
        <div className="page-header-main">
          <div className="page-title-row">
            <span className="page-icon-badge">
              <IconContacts className="icon" />
            </span>
            <div>
              <h2 className="editor-title">{t("contacts.title")}</h2>
            </div>
          </div>
        </div>
        <div className="page-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={duplicatesLoading}
            onClick={() => void openDuplicateFinder()}
          >
            <IconCopy className="icon" />
            {t("contacts.findDuplicates")}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => setImportOpen(true)}
          >
            <IconUpload className="icon" />
            {t("contacts.importFile")}
          </button>
        </div>
      </header>

      <LoadErrorBanner failed={loadFailed} onRetry={() => void reload()} />
      {error !== null ? (
        <p className="alert alert-error" role="alert">
          {error}
        </p>
      ) : null}
      {pendingDeleteContact !== null ? (
        <ListDeleteConfirm
          name={pendingDeleteContact.name}
          what={t("contacts.deleteWhat")}
          onConfirm={async () => {
            await removeContact(pendingDeleteContact.id);
            setPendingDeleteId(null);
          }}
          onCancel={() => setPendingDeleteId(null)}
        />
      ) : null}

      <div className="contacts-layout">
        <aside className="contacts-sidebar">
          <div className="dash-card-head">
            <span className="side-heading">{t("contacts.directory")}</span>
            {loadFailed ? null : (
              <span className="badge">
                {contacts.length >= limit
                  ? `${contacts.length}+`
                  : contacts.length}
              </span>
            )}
          </div>
          <span className="input-icon-wrap">
            <input
              className="input"
              type="search"
              placeholder={t("contacts.searchPlaceholder")}
              aria-label={t("contacts.searchAria")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <IconSearch className="icon input-icon" />
          </span>

          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void addContact();
            }}
          >
            <input
              aria-label={t("contacts.newNameAria")}
              placeholder={t("contacts.newNamePlaceholder")}
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={saving || newName.trim().length === 0}
            >
              {t("contacts.add")}
            </button>
          </form>

          {loading ? (
            <Skeleton count={5} />
          ) : loadFailed ? null : visible.length === 0 ? (
            <EmptyState>
              {contacts.length === 0
                ? t("contacts.emptyAll")
                : t("contacts.emptySearch")}
            </EmptyState>
          ) : (
            <>
              {checkedIds.size > 0 ? (
                <div className="row-actions contacts-bulk-bar">
                  <span className="badge">
                    {t("contacts.selectedCount", { count: checkedIds.size })}
                  </span>
                  {checkedContacts.length >= 2 ? (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={openMerge}
                    >
                      {checkedContacts.length > 2
                        ? t("contacts.mergeAll", {
                            count: checkedContacts.length,
                          })
                        : t("contacts.merge")}
                    </button>
                  ) : null}
                  <ConfirmButton
                    className="btn btn-danger"
                    what={t("contacts.deleteWhat")}
                    onConfirm={trashChecked}
                  >
                    <IconTrash className="icon" /> {t("common.moveToTrash")}
                  </ConfirmButton>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => setCheckedIds(new Set())}
                  >
                    {t("contacts.clearSelection")}
                  </button>
                </div>
              ) : null}
              <ul className="side-list">
                {visible.map((c) => (
                  <li key={c.id} className="contacts-row">
                    <input
                      type="checkbox"
                      aria-label={t("contacts.selectAria", { name: c.name })}
                      checked={checkedIds.has(c.id)}
                      onChange={() => toggleChecked(c.id)}
                    />
                    <button
                      type="button"
                      className={`side-btn${selectedId === c.id ? " is-active" : ""}${cursorId === c.id ? " is-kb-cursor" : ""}`}
                      data-kb-cursor={cursorId === c.id || undefined}
                      onClick={() => {
                        setCursorId(c.id);
                        void select(c.id);
                      }}
                    >
                      <span className="row-title">
                        <ContactAvatar contact={c} />
                        <span>{c.name}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          {!loading ? (
            <LoadMore
              shown={visible.length}
              limit={limit}
              onMore={() => setLimit(moreRows(limit))}
            />
          ) : null}
        </aside>

        <section className="contacts-detail">
          {detail && selectedContact ? (
            <>
              <div className="dash-card-head">
                <div className="row-title">
                  <ContactAvatar contact={selectedContact} />
                  <h3 className="settings-heading">{selectedContact.name}</h3>
                  {selectedContact.nickname.trim() !== "" ? (
                    <span className="chip">{selectedContact.nickname}</span>
                  ) : null}
                  {roleLine(selectedContact) !== "" ? (
                    <span className="muted contact-role">
                      {roleLine(selectedContact)}
                    </span>
                  ) : null}
                  {selectedContact.birthday ? (
                    <span className="badge badge-accent">
                      {t("contacts.birthdayBadge", {
                        date: birthdayLabel(selectedContact.birthday, locale),
                      })}
                    </span>
                  ) : null}
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={saving}
                    onClick={() => void saveContact()}
                  >
                    <IconEdit className="icon" /> {t("contacts.save")}
                  </button>
                  <ConfirmButton
                    className="btn btn-danger"
                    what={t("contacts.deleteWhat")}
                    onConfirm={() => removeContact(selectedContact.id)}
                  >
                    <IconTrash className="icon" /> {t("common.moveToTrash")}
                  </ConfirmButton>
                </div>
              </div>

              <div className="entry-form contact-form">
                <div className="form-grid">
                  <label>
                    {t("contacts.nameLabel")}
                    <input
                      className="input"
                      value={edit.name}
                      onChange={(e) =>
                        setEdit({ ...edit, name: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    {t("contacts.addressLabel")}
                    <input
                      className="input"
                      value={edit.address}
                      placeholder={t("contacts.addressPlaceholder")}
                      onChange={(e) =>
                        setEdit({ ...edit, address: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    {t("contacts.orgLabel")}
                    <input
                      className="input"
                      value={edit.org}
                      onChange={(e) =>
                        setEdit({ ...edit, org: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    {t("contacts.jobTitleLabel")}
                    <input
                      className="input"
                      value={edit.title}
                      onChange={(e) =>
                        setEdit({ ...edit, title: e.target.value })
                      }
                    />
                  </label>
                  <label>
                    {t("contacts.nicknameLabel")}
                    <input
                      className="input"
                      value={edit.nickname}
                      onChange={(e) =>
                        setEdit({ ...edit, nickname: e.target.value })
                      }
                    />
                  </label>
                </div>
                <label>
                  {t("contacts.birthdayLabel")}
                  <span className="editor-row">
                    <select
                      className="select"
                      aria-label={t("contacts.birthdayTypeAria")}
                      value={edit.mode}
                      onChange={(e) =>
                        setEdit({
                          ...edit,
                          mode: e.target.value as BirthdayMode,
                          birthday: "",
                        })
                      }
                    >
                      <option value="none">{t("contacts.birthdayNone")}</option>
                      <option value="date">{t("contacts.birthdayFull")}</option>
                      <option value="monthday">
                        {t("contacts.birthdayMonthDay")}
                      </option>
                    </select>
                    {edit.mode === "date" ? (
                      <span className="input-icon-wrap">
                        <input
                          className="input"
                          type="date"
                          aria-label={t("contacts.birthdayDateAria")}
                          value={
                            edit.birthday.length >= 10 ? edit.birthday : ""
                          }
                          onChange={(e) =>
                            setEdit({ ...edit, birthday: e.target.value })
                          }
                        />
                        <IconCalendar className="icon input-icon is-end" />
                      </span>
                    ) : null}
                    {edit.mode === "monthday" ? (
                      <input
                        className="input"
                        aria-label={t("contacts.birthdayMonthDayAria")}
                        placeholder="MM-DD"
                        value={edit.birthday}
                        onChange={(e) =>
                          setEdit({ ...edit, birthday: e.target.value })
                        }
                      />
                    ) : null}
                  </span>
                </label>
                {birthdayError ? (
                  <p className="limit-warn" role="alert">
                    {birthdayError}
                  </p>
                ) : null}
                <label>
                  {t("contacts.notesLabel")}
                  <textarea
                    className="textarea"
                    rows={3}
                    value={edit.notes}
                    onChange={(e) =>
                      setEdit({ ...edit, notes: e.target.value })
                    }
                  />
                </label>
              </div>

              <section className="contact-detail-section">
                <h3 className="side-heading">
                  {t("contacts.channelsHeading")}
                </h3>
                {detail.channels.length === 0 ? (
                  <p className="muted">{t("contacts.channelsEmpty")}</p>
                ) : (
                  <ul className="budget-list">
                    {detail.channels.map((ch) => (
                      <li key={ch.id} className="budget-row">
                        <span className="row-title">
                          <span className="chip">
                            {channelKindLabel(ch.kind)}
                          </span>{" "}
                          <b>{ch.value}</b>
                          {ch.is_primary === 1 ? (
                            <span className="chip chip-accent">
                              {t("contacts.primaryBadge")}
                            </span>
                          ) : null}
                        </span>
                        <span className="row-actions">
                          {ch.is_primary === 1 ? null : (
                            <button
                              type="button"
                              className="btn btn-ghost"
                              disabled={busyRow !== null}
                              onClick={() => void makePrimary(ch.id)}
                            >
                              {t("contacts.makePrimary")}
                            </button>
                          )}
                          <ConfirmButton
                            className="btn btn-ghost"
                            what={t("contacts.channelDeleteWhat", {
                              kind: channelKindLabel(ch.kind),
                            })}
                            onConfirm={() => removeChannel(ch.id)}
                          >
                            {t("common.delete")}
                          </ConfirmButton>
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void addChannel();
                  }}
                >
                  <select
                    className="select"
                    aria-label={t("contacts.channelKindAria")}
                    value={channelDraft.kind}
                    onChange={(e) =>
                      setChannelDraft({
                        ...channelDraft,
                        kind: e.target.value as ContactChannelKind,
                      })
                    }
                  >
                    {CHANNEL_KINDS.map((k) => (
                      <option key={k.key} value={k.key}>
                        {t(k.labelKey)}
                      </option>
                    ))}
                  </select>
                  <input
                    aria-label={t("contacts.channelValueAria")}
                    placeholder={t("contacts.channelValuePlaceholder")}
                    value={channelDraft.value}
                    onChange={(e) =>
                      setChannelDraft({
                        ...channelDraft,
                        value: e.target.value,
                      })
                    }
                  />
                  <label className="check-label">
                    <input
                      type="checkbox"
                      checked={channelDraft.primary}
                      onChange={(e) =>
                        setChannelDraft({
                          ...channelDraft,
                          primary: e.target.checked,
                        })
                      }
                    />
                    {t("contacts.primaryBadge")}
                  </label>
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={
                      channelDraft.value.trim().length === 0 || addingChannel
                    }
                  >
                    {t("contacts.addChannel")}
                  </button>
                </form>
              </section>

              <section className="contact-detail-section">
                <h3 className="side-heading">{t("contacts.tagsHeading")}</h3>
                {detail.tags.length === 0 ? (
                  <p className="muted">{t("contacts.tagsEmpty")}</p>
                ) : (
                  <div className="note-meta">
                    {detail.tags.map((tag) => (
                      <span key={tag} className="chip">
                        {tag}
                        <button
                          type="button"
                          className="side-remove"
                          aria-label={t("contacts.removeTagAria", { tag })}
                          disabled={busyRow !== null}
                          onClick={() => void removeTag(tag)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <form
                  className="inline-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void addTag();
                  }}
                >
                  <input
                    aria-label={t("contacts.newTagAria")}
                    placeholder={t("contacts.newTagPlaceholder")}
                    value={newTag}
                    onChange={(e) => setNewTag(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn"
                    disabled={newTag.trim().length === 0 || addingTag}
                  >
                    {t("contacts.addTag")}
                  </button>
                </form>
              </section>
              {/* Relationships live with the contact they belong to. */}
              <LinksSection
                entity={{ type: "contact", id: selectedContact.id }}
                onOpenEntity={p.onOpenEntity}
              />
            </>
          ) : loadFailed && !focusMissing ? null : (
            <EmptyState>
              {focusMissing
                ? t("contacts.missing")
                : t("contacts.selectPrompt")}
            </EmptyState>
          )}
        </section>
      </div>

      {mergeOpen && mergeCandidates.length >= 2 ? (
        <Dialog
          labelledBy="contacts-merge-title"
          onClose={closeMerge}
          locked={merging}
        >
          <h3 className="settings-heading" id="contacts-merge-title">
            {mergeCandidates.length > 2
              ? t("contacts.mergeTitleMany")
              : t("contacts.mergeTitle")}
          </h3>
          <p className="muted">
            {mergeCandidates.length > 2
              ? t("contacts.mergeHintMany")
              : t("contacts.mergeHint")}
          </p>
          {mergeError !== null ? (
            <p className="alert alert-error" role="alert">
              {mergeError}
            </p>
          ) : null}
          {mergeCandidates.map((c) => (
            <label key={c.id} className="exports-group">
              <input
                type="radio"
                name="merge-survivor"
                checked={survivorId === c.id}
                onChange={() => setSurvivorId(c.id)}
              />
              <ContactAvatar contact={c} />
              <span>
                <span className="exports-group-title">{c.name}</span>
                <span className="muted">{t("contacts.mergeKeep")}</span>
              </span>
            </label>
          ))}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={merging}
              onClick={() => void doMerge()}
            >
              {mergeCandidates.length > 2
                ? t("contacts.mergeAll", { count: mergeCandidates.length })
                : t("contacts.merge")}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={merging}
              onClick={closeMerge}
            >
              {t("common.cancel")}
            </button>
          </div>
        </Dialog>
      ) : null}

      {duplicateOpen ? (
        <Dialog
          labelledBy="contacts-duplicates-title"
          onClose={() => setDuplicateOpen(false)}
        >
          <h3 className="settings-heading" id="contacts-duplicates-title">
            {t("contacts.duplicatesTitle")}
          </h3>
          {duplicatesLoading ? (
            <Skeleton count={3} />
          ) : duplicatesError !== null ? (
            <>
              <p className="alert alert-error" role="alert">
                {duplicatesError}
              </p>
              <div className="row-actions">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => void loadDuplicateGroups()}
                >
                  {t("contacts.findDuplicates")}
                </button>
              </div>
            </>
          ) : duplicateGroups.length === 0 ? (
            <p className="muted">{t("contacts.duplicatesNone")}</p>
          ) : (
            <>
              <p className="muted">{t("contacts.duplicatesHint")}</p>
              <div className="duplicate-groups">
                {duplicateGroups.map((group) => (
                  <section key={group.key} className="duplicate-group">
                    <div className="duplicate-group-head">
                      <span className="badge">{group.contacts.length}</span>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => openGroupMerge(group)}
                      >
                        {group.contacts.length > 2
                          ? t("contacts.mergeAll", {
                              count: group.contacts.length,
                            })
                          : t("contacts.merge")}
                      </button>
                    </div>
                    <ul className="budget-list">
                      {group.contacts.map((c) => {
                        const preview = duplicateChannelPreview(group, c.id);
                        return (
                          <li key={c.id} className="budget-row">
                            <span className="duplicate-contact">
                              <span className="row-title">
                                <ContactAvatar contact={c} />
                                <span>{c.name}</span>
                              </span>
                              {preview !== "" ? (
                                <span className="muted duplicate-contact-channels">
                                  {preview}
                                </span>
                              ) : null}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
              </div>
            </>
          )}
          <div className="row-actions">
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setDuplicateOpen(false)}
            >
              {t("common.close")}
            </button>
          </div>
        </Dialog>
      ) : null}

      {importOpen ? (
        <ImportDialog
          title={t("contacts.importTitle")}
          templateCsv={CONTACTS_TEMPLATE_CSV}
          templateName="purple-memo-contacts-template.csv"
          onPick={readImportFile}
          chooseLabel={t("import.chooseContactFile")}
          // One picker for both formats: `parseContactsFile` reads the file's
          // own content, so a `.vcf` goes to the vCard mapper and a CSV to the
          // row mapper without the user choosing a format first.
          accept=".csv,.vcf,.vcard,text/csv,text/vcard,text/x-vcard"
          fileHint={t("contacts.importHint")}
          parse={parseContactsFile}
          columns={[
            { key: "name", label: t("contacts.nameLabel") },
            {
              key: "channels",
              label: t("contacts.channelsHeading"),
              render: (row) =>
                row.channels.length === 0
                  ? "—"
                  : row.channels
                      .map((ch) => `${channelKindLabel(ch.kind)}: ${ch.value}`)
                      .join("; "),
            },
            {
              key: "birthday",
              label: t("contacts.birthdayLabel"),
              render: (row) =>
                row.birthday === null
                  ? "—"
                  : birthdayLabel(row.birthday, locale),
            },
            {
              key: "address",
              label: t("contacts.addressLabel"),
              render: (row) => (row.address === "" ? "—" : row.address),
            },
            {
              key: "tags",
              label: t("contacts.tagsHeading"),
              render: (row) =>
                row.tags.length === 0 ? "—" : row.tags.join("; "),
            },
            {
              key: "notes",
              label: t("contacts.notesLabel"),
              render: (row) => (row.notes === "" ? "—" : row.notes),
            },
          ]}
          onConfirm={async (rows) => {
            // One batch; a failure throws before the list refresh and the
            // toast, and the dialog keeps its preview for a retry.
            await insertImportedContacts(rows);
            await reload();
            toast.success(plural("contacts.imported", rows.length));
            return { imported: rows.length };
          }}
          onClose={() => setImportOpen(false)}
        />
      ) : null}
    </div>
  );
}
