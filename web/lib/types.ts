import type { ContentKind } from "./content-contract";

export type { ContentKind };

export type ItemStatus = "draft" | "published" | "archived";

export type ItemType =
  | "report"
  | "deck"
  | "diagram"
  | "tool"
  | "code-review"
  | "design-system"
  | "explainer"
  | "data"
  | "letter"
  | "answer"
  | "other";

export type ManifestFile = {
  path: string;
  blob_key: string;
  sha256: string;
  bytes: number;
  contentType?: string;
  change?: string;
};

export type Item = {
  id: string;
  slug: string;
  relPath: string | null;
  title: string;
  summary: string;
  type: ItemType;
  category: string;
  tags: string[];
  theme: string | null;
  interactive: boolean;
  status: ItemStatus;
  currentChangesetId: string | null;
  publishedAt: string | null;
  /** Latest activity: creation, publish, content revision or source change. */
  activityAt: string;
  /**
   * Source write time recorded when the source-date switch was honoured
   * (migration 0020). Null when the switch is off or the item has no source
   * time. A later update never retimes it.
   */
  sourceDate: string | null;
  /** Source file write time as the ingester last saw it; null without a source file. */
  sourceMtime: string | null;
  /** Per-item switch: the item starts at its source write time, not its arrival. */
  honorSourceDate: boolean;
  tombstonedAt: string | null;
  createdAt: string;
  updatedAt: string;
  entryPath: string | null;
  mime: string | null;
  /** Semantic-contract classification; absent when a read omits 0009 columns. */
  contentKind?: ContentKind;
  /** Semantic contract version; null for legacy and interactive content. */
  schemaVersion?: number | null;
};

export type ItemDetail = Item & {
  files: ManifestFile[];
  latestChangesetId: string | null;
  agentName: string | null;
};

export type GitProjectionStatus = "pending" | "committed" | "failed";

/** One row of the owner-visible changeset history for a reader item. */
export type ItemChangeset = {
  id: string;
  parentId: string | null;
  createdAt: string;
  gitStatus: GitProjectionStatus;
  gitCommit: string | null;
  message: string | null;
};

export type Note = {
  id: string;
  body: string;
  createdAt: string;
  updatedAt: string;
};

export type ReadState = {
  progress: number;
  position: string | null;
  lastReadAt: string;
};

export type SavedView = {
  id: string;
  name: string;
  query: Record<string, string>;
  pinned: boolean;
};

export type InboxEvent = {
  id: string;
  kind: string;
  itemSlug: string | null;
  itemTitle: string | null;
  payload: Record<string, unknown>;
  createdAt: string;
  readAt: string | null;
  handledAt: string | null;
};

export type AgentRequest = {
  id: string;
  patternSlug: string | null;
  theme: string | null;
  prompt: string;
  status: "open" | "accepted" | "done" | "declined";
  createdAt: string;
};

export type Pattern = {
  id: string;
  slug: string;
  name: string;
  type: string;
  description: string;
  manifest: Record<string, unknown>;
  previewBlob: string | null;
  version: number;
};

export type Brand = {
  name: string;
  mark: string;
  favicon: string;
  footer: string;
  supportEmail: string;
};

export type Material = {
  slug: string;
  name: string;
  light: Record<string, string>;
  dark: Record<string, string>;
};

export type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  isOwner: boolean;
};

export type AgentIdentity = {
  id: string;
  scopes: string[];
};

/** Owner-facing share metadata; token hashes are never returned. */
export type ShareSummary = {
  id: string;
  itemId: string;
  itemSlug: string;
  itemTitle: string;
  creatorAgentKeyId: string | null;
  creatorName: string | null;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string | null;
  singleUse: boolean;
  usedAt: string | null;
  openedAt: string | null;
  accessCount: number;
  lastAccessAt: string | null;
  revokedAt: string | null;
};

/** Owner-managed read grant for one agent key and one item. */
export type AgentKeyGrant = {
  agentKeyId: string;
  itemId: string;
  itemSlug: string;
  itemTitle: string;
  keyName: string;
  createdBy: string | null;
  createdAt: string;
};

/**
 * Instance policy for the Workbench. `owner_only` is the default; member
 * modes keep owner controls hidden and are enforced on the server.
 */
export type WorkbenchVisibility = "owner_only" | "member_requests" | "member_full";

export type Settings = {
  setupComplete: boolean;
  allowedEmailDomain: string;
  allowedEmails: string[];
  brand: Brand;
  material: string | null;
  importAllow: string[];
  importDeny: string[];
  contentOrigin: string | null;
  workbenchVisibility: WorkbenchVisibility;
};

export const DEFAULT_BRAND: Brand = {
  name: "Briefing Portal",
  mark: "B",
  favicon: "/favicon.ico",
  footer: "",
  supportEmail: "",
};
