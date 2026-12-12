// The wiki-link resolver, shared through context.
//
// `MarkdownLink` renders every anchor in a preview, including the
// `purple-memo-note:` anchors a `[[Note name]]` link rewrites to. The click
// must open (or offer to create) that note — but "open" means a page switch
// on the desktop, a route push on the phone, and a note switch in the pop-up
// reader. One context, wired by each host preview, so the link component
// stays ignorant of navigation and every surface resolves names the same way.

import type { MouseEvent, ReactNode } from "react";
import { createContext, useContext } from "react";
import type { WikiLinkActions } from "./WikiLink.tsx";

export interface WikiLinkContextValue {
  onWikiClick: (event: MouseEvent, name: string) => void;
  actions: WikiLinkActions;
}

const WikiLinkContext = createContext<WikiLinkContextValue | null>(null);

export function WikiLinkProvider({
  value,
  children,
}: {
  value: WikiLinkContextValue;
  children: ReactNode;
}) {
  return (
    <WikiLinkContext.Provider value={value}>
      {children}
    </WikiLinkContext.Provider>
  );
}

export function useWikiLinkContext(): WikiLinkContextValue | null {
  return useContext(WikiLinkContext);
}
