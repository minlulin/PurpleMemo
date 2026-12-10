// A refused repository call, carrying a translation key instead of English
// text (audit M10).
//
// The catalogue was complete, but the repositories beneath it threw plain
// `Error` with English sentences, so a Burmese user met English exactly on the
// failure paths — a bad amount, a job total under what was paid, a Trash item
// that cannot be restored. `errText` already renders a keyed error in the
// locale active when it is shown; this class is that shape for the lib layer,
// the same design as `InboxError`.
//
// `message` stays the English sentence, for logs, tests and any caller that
// reads `Error.message`; the UI shows the key.

import { type MessageKey, type MessageParams, translate } from "./i18n.ts";

export class RefusalError extends Error {
  readonly messageKey: MessageKey;
  readonly params: MessageParams;

  constructor(messageKey: MessageKey, params: MessageParams = {}) {
    super(translate("en", messageKey, params));
    this.name = "RefusalError";
    this.messageKey = messageKey;
    this.params = params;
  }
}
