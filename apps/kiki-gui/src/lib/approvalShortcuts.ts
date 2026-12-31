export function approvalShortcutPreviewPanel(preview: Element, target: Element | null): HTMLElement | null {
  if (preview.closest('[hidden], [inert]') !== null) return null;
  const panel = preview.querySelector<HTMLElement>('[data-preview-tabpanel]:not([hidden]):not([inert])');
  if (panel === null) return null;
  const tab = target?.closest<HTMLElement>('[data-preview-tab]') ?? null;
  if (tab !== null && (tab.getAttribute('aria-selected') !== 'true'
    || (tab.dataset['previewTabKey'] ?? tab.dataset['previewTab']) !== panel.dataset['previewTabpanel'])) return null;
  const focusedPanel = target?.closest('[data-preview-tabpanel]') ?? null;
  return focusedPanel !== null && focusedPanel !== panel ? null : panel;
}

export function approvalShortcutInTray(tray: Element, target: Element | null): boolean {
  if (tray.closest('[hidden], [inert]') !== null) return false;
  const preview = target?.closest('[data-preview-workspace]') ?? null;
  if (preview === null) return tray.closest('[data-preview-workspace]') === null;
  return approvalShortcutPreviewPanel(preview, target)?.contains(tray) === true;
}

export function clickApprovalShortcut(root: ParentNode, approvalId: string, decision: 'approved' | 'rejected'): void {
  const control = decision === 'approved' ? '[data-approval-approve]' : '[data-approval-reject]';
  for (const card of root.querySelectorAll<HTMLElement>('[data-approval-id]')) {
    if (card.dataset['approvalId'] !== approvalId || card.closest('[hidden], [inert]') !== null) continue;
    const button = card.querySelector<HTMLButtonElement>(`button${control}:not(:disabled)`);
    if (button !== null) button.click();
    return;
  }
}
