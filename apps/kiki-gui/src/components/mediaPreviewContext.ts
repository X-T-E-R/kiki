/**
 * Media preview context — kept separate from the provider so consumers
 * (Markdown links, tool cards) do not import the overlay components and the
 * module graph stays acyclic.
 */

import { createContext, createElement, useContext, type ReactNode } from 'react';
import type { FileReference, MediaRef } from '@kiki/session-core/composer/media';
import type { Block } from '@kiki/session-core/session';
import type { PreviewResource } from '../state/previewResource';
import type { GalleryImage } from './mediaGallery';

const GalleryOrderContext = createContext<{ agentId: string; order: number; blockId: string } | null>(null);

export function MediaGalleryOrder({ children, ...value }: { agentId: string; order: number; blockId: string; children: ReactNode }) {
  return createElement(GalleryOrderContext.Provider, { value }, children);
}

export function useMediaGalleryOrder() { return useContext(GalleryOrderContext); }

export interface MediaPreviewApi {
  /** Session owning canonical or staged media IDs. */
  readonly sessionId: string | undefined;
  /** Session workspace cwd; anchors relative file links. */
  readonly cwd: string | undefined;
  /** Open the fullscreen image lightbox for a ready URL (data:/blob:/http). */
  readonly openImage: (src: string, name?: string, agentId?: string) => void;
  /** Canonical source remains valid when virtualized thumbnails unmount. */
  readonly openGalleryImage?: (item: MediaRef, agentId?: string, initialSrc?: string, occurrenceId?: string) => void;
  /** Retain source descriptors, never a thumbnail's expiring blob URL. */
  readonly registerGalleryImage?: (image: GalleryImage) => void;
  /** Register an agent timeline's live block list so gallery order tracks prepends and expansions. */
  readonly registerAgentBlocks?: (agentId: string, owner: object, blocks: readonly Block[] | undefined) => void;
  /** Open any unified PreviewResource (live host file or session copy) in the resident preview workspace. */
  readonly openResource?: (resource: PreviewResource, navigation?: FileReference, size?: number) => void;
  /** Open a raw filesystem path or an already-resolved FileReference. Strings
   * are never URI-decoded or stripped of citation suffixes. Citation entrances
   * resolve text or hrefs to FileReference first; navigation never enters a
   * filesystem request, and every new reference repositions the existing tab. */
  readonly openFile: (reference: string | FileReference) => void;
  /** Open a subagent panel tab in the preview workspace. */
  readonly openAgentPanel: (agentId: string, title?: string) => void;
  /** Open a read-only built-in skill in the preview workspace. */
  readonly openBuiltinSkill: (name: string) => void;
  /** Open an attachment: images open in the gallery lightbox; all other kinds open as a resource tab. */
  readonly openAttachment: (item: MediaRef, galleryAgentId?: string) => void;
  /** Open a canonical attachment inside the resident preview workspace. */
  readonly openAttachmentInWorkspace?: (item: MediaRef) => void;
  /** Open a web URL inside the resident preview workspace. */
  readonly openWeb?: (url: string, title?: string) => void;
  /** Open a sandboxed plugin panel tab inside the resident preview workspace. */
  readonly openPluginPanel?: (pluginId: string, panelId: string, title?: string) => void;
  /** Number of open preview tabs (0 → the header toggle hides itself). */
  readonly previewTabCount: number;
  /** Whether the preview workspace panel is currently expanded. */
  readonly previewPanelOpen: boolean;
  /** Desired width of an expanded preview, also while the cockpit hides it. */
  readonly previewPanelWidth?: number;
  /** Whether the expanded preview workspace is maximized across the conversation row. */
  readonly previewMaximized?: boolean;
  /** Toggle maximized mode on the preview workspace. */
  readonly togglePreviewMaximized?: () => void;
  /** Explicitly set maximized mode on the preview workspace. */
  readonly setPreviewMaximized?: (maximized: boolean) => void;
  /** Collapse/expand the preview workspace (tabs are preserved). */
  readonly togglePreviewPanel: () => void;
  /**
   * Agent id of the panel tab the user is looking at right now (active tab in
   * an expanded workspace); `undefined` when the focused surface is a resource
   * tab, a collapsed panel, or no tabs — the shared right rail then belongs
   * to the main session.
   */
  readonly activeAgentPanelId: string | undefined;
  /**
   * `<pluginId>:<panelId>` of the plugin panel tab the user is looking at right
   * now (active tab in an expanded workspace); `undefined` otherwise.
   */
  readonly activePluginPanelKey?: string;
}

export const MediaPreviewContext = createContext<MediaPreviewApi | null>(null);

/** Null outside a MediaPreviewProvider — callers fall back to plain rendering. */
export function useMediaPreview(): MediaPreviewApi | null {
  return useContext(MediaPreviewContext);
}
