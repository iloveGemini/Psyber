export type SpaceNoteKind = "note" | "checklist";
export type SpaceActor = "user" | "resident";
export type CapsuleState = "none" | "sealed" | "ready" | "unsealed";

export interface SpaceFrontmatter {
  title?: string;
  kind?: SpaceNoteKind;
  author?: SpaceActor;
  contributors?: SpaceActor[];
  pinned?: boolean;
  visible_title?: boolean;
  hidden?: boolean;
  images?: string[];
  unlock_at?: string;
  unsealed_at?: string;
  created?: string;
  updated?: string;
}

export interface ChecklistSummary {
  done: number;
  total: number;
}

export interface DeskCardRecord {
  path: string;
  title: string;
  action: "created" | "updated" | "moved";
  excerpt?: string;
  kind?: SpaceNoteKind;
  pinned?: boolean;
  isMarkdown: boolean;
  mimeType?: string;
  size?: number;
  unlockAt?: string;
  capsuleState?: CapsuleState;
}

export interface UserSharePayload {
  noteId?: string;
  requestId?: string;
  title: string;
  content: string;
  images?: string[];
  oneTime: true;
}

export interface DeskNoteSummary {
  path: string;
  title: string;
  kind: SpaceNoteKind;
  author: SpaceActor;
  contributors: SpaceActor[];
  coauthored: boolean;
  canUserMoveToDrawer: boolean;
  pinned: boolean;
  excerpt: string;
  checklistSummary?: ChecklistSummary;
  images: string[];
  unlockAt?: string;
  unsealedAt?: string;
  capsuleState: CapsuleState;
  createdAt: number;
  updatedAt: number;
  hasUnreadUpdate?: boolean;
}

export interface DeskNoteDetail extends DeskNoteSummary {
  content: string;
  raw: string;
  mimeType?: string;
  size?: number;
  isBinary?: boolean;
  tooLargeForPreview?: boolean;
}

export interface DeskFileSummary {
  path: string;
  name: string;
  mimeType: string;
  isImage: boolean;
  size: number;
  updatedAt: number;
  hasUnreadUpdate?: boolean;
}

export interface DeskDoorNoteItem {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  openedAt?: number;
  readByResident?: boolean;
}

export interface DeskOverview {
  items: DeskNoteSummary[];
  files: DeskFileSummary[];
  doorNotes: DeskDoorNoteItem[];
  unseenCount?: number;
}

export interface UserDrawerNoteSummary {
  id: string;
  title: string;
  kind: SpaceNoteKind;
  visibleTitle: boolean;
  excerpt: string;
  checklistSummary?: ChecklistSummary;
  images: string[];
  unlockAt?: string;
  unsealedAt?: string;
  capsuleState: CapsuleState;
  createdAt: number;
  updatedAt: number;
  hasUnreadUpdate?: boolean;
}

export interface UserDrawerNoteDetail extends UserDrawerNoteSummary {
  content: string;
  raw: string;
}

export interface VisibleUserNoteForResident {
  id: string;
  title: string;
  kind: SpaceNoteKind;
  updatedAt: number;
  pendingRequestId?: string;
}

export interface ResidentDrawerEntrySummary {
  path: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pendingRequestId?: string;
}

export type CollectionKind =
  | "quote"
  | "share"
  | "image"
  | "hub_note"
  | "voice"
  | "video"
  | "artwork";

export const VALID_COLLECTION_KINDS = new Set<CollectionKind>([
  "quote",
  "share",
  "image",
  "hub_note",
  "voice",
  "video",
  "artwork",
]);

export interface UserCollectionItem {
  id: string;
  kind: CollectionKind;
  title: string | null;
  excerpt: string;
  note: string;
  mediaHash: string | null;
  mediaUrl: string | null;
  sourceEventId: string | null;
  sourceSessionId: string | null;
  sourceHubItemId: string | null;
  sourceAuthor: SpaceActor | null;
  sourceCreatedAt: number | null;
  tags: string[];
  createdAt: number;
  updatedAt: number;
}

export type DrawerAccessRequestStatus =
  | "pending"
  | "approved_once"
  | "moved_to_desk"
  | "declined"
  | "cancelled";

export type DrawerAccessDecision = "approve_once" | "move_to_desk" | "decline";

export interface DrawerAccessRequestRecord {
  id: string;
  requester: SpaceActor;
  targetOwner: SpaceActor;
  targetId: string;
  targetTitle: string;
  reason: string;
  status: DrawerAccessRequestStatus;
  shareEventId: string | null;
  deskPath: string | null;
  replyNote: string;
  createdAt: number;
  decidedAt: number | null;
}

export interface DeskRuntimeSnippet {
  block: string;
  maxUserUpdatedAt: number | null;
}
