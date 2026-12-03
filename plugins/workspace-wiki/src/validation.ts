import type { WikiSourcePage, WorkspaceWikiPage } from './schemas.js';
import { WIKI_OVERVIEW_PAGE_ID } from './schemas.js';
import {
  buildWikiDetailMissingOverviewLinkError,
  buildWikiDuplicatePageNameError,
  buildWikiInvalidActiveLinkError,
  buildWikiInvalidPageCitationsError,
  buildWikiOverviewMissingDetailLinkError,
  buildWikiSecretLikeContentError,
  buildWikiUnresolvedCitationError,
  buildWikiUnusedCitationError,
  WIKI_DUPLICATE_PAGE_IDS_ERROR,
  WIKI_REQUIRED_OVERVIEW_ERROR,
} from './prompts.js';

type ValidatedWikiPage = WikiSourcePage | WorkspaceWikiPage;

const SECRET_PATTERN = /(?:-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----|\b(?:api[_-]?key|secret|token|password)\s*[:=]\s*['\"]?[A-Za-z0-9_\-/+=]{16,})/i;

function normalize(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function active(page: ValidatedWikiPage): boolean {
  return !page.archived_at;
}

export function citationMarkers(body: string): string[] {
  return [...body.matchAll(/\[\^([A-Za-z0-9_-]+)\]/g)].map((match) => match[1]!);
}

export function pageContainsSecret(page: Pick<
  ValidatedWikiPage,
  'title' | 'summary' | 'body_markdown'
> & { tags?: readonly string[]; aliases?: readonly string[] }): boolean {
  return [
    page.title,
    page.summary,
    page.body_markdown,
    ...(page.tags ?? []),
    ...(page.aliases ?? []),
  ].some((value) => SECRET_PATTERN.test(value));
}

export function validateWikiPages(pages: readonly ValidatedWikiPage[]): void {
  const names = new Map<string, string>();
  const ids = new Set(pages.map((page) => page.id));
  if (ids.size !== pages.length) throw new Error(WIKI_DUPLICATE_PAGE_IDS_ERROR);

  const overviewPages = pages.filter((page) => page.id === WIKI_OVERVIEW_PAGE_ID);
  if (overviewPages.length !== 1 || !active(overviewPages[0]!)) {
    throw new Error(WIKI_REQUIRED_OVERVIEW_ERROR);
  }
  const overviewLinks = new Set(overviewPages[0]!.links);
  const activePages = pages.filter(active);
  for (const page of activePages) {
    if (page.id !== WIKI_OVERVIEW_PAGE_ID) {
      if (!overviewLinks.has(page.id)) {
        throw new Error(buildWikiOverviewMissingDetailLinkError(page.id));
      }
      if (!page.links.includes(WIKI_OVERVIEW_PAGE_ID)) {
        throw new Error(buildWikiDetailMissingOverviewLinkError(page.id));
      }
    }
    if (pageContainsSecret(page)) {
      throw new Error(buildWikiSecretLikeContentError(page.id));
    }
    const markers = citationMarkers(page.body_markdown);
    const markerKeys = new Set(markers);
    if (markerKeys.size !== page.citations.length) {
      throw new Error(buildWikiInvalidPageCitationsError(page.id));
    }
    for (const key of markerKeys) {
      if (!page.citations.some((citation) => citation.key === key)) {
        throw new Error(buildWikiUnresolvedCitationError(page.id, key));
      }
    }
    for (const citation of page.citations) {
      if (!markers.includes(citation.key)) {
        throw new Error(buildWikiUnusedCitationError(page.id, citation.key));
      }
    }
    for (const value of [page.title, ...page.aliases].map(normalize)) {
      const existing = names.get(value);
      if (existing && existing !== page.id) {
        throw new Error(buildWikiDuplicatePageNameError(value));
      }
      names.set(value, page.id);
    }
    for (const link of page.links) {
      const target = pages.find((candidate) => candidate.id === link);
      if (!target || !active(target)) {
        throw new Error(buildWikiInvalidActiveLinkError(page.id, link));
      }
    }
  }
}
