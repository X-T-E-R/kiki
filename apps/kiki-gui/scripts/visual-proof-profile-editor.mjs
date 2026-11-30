/**
 * Visual-proof walker for the Agents team view and profile editor (fixture
 * `profile-editor`): the team table, the editor sheet tab by tab, subagents
 * with lease pins and model candidates, the Advanced tab, the
 * raw file, diagnostics (missing alias, a shadowed file), the new-profile
 * starts, and an external-engine profile. Both themes; 1440 and 390.
 */

export function createProfileEditorWalker({ page, shot, resizeViewport, setProofTheme, view, webUrl, fixtureUrl, fixtureToken, control }) {
  const url = (path) => `${webUrl}${path}${path.includes('?') ? '&' : '?'}server=${encodeURIComponent(fixtureUrl())}&token=${fixtureToken}`;
  // The agent editor is an in-page detail, not a dialog.
  const sheet = () => page.locator('[data-agent-detail]');
  // Creating an agent is a side panel over the list.
  const createPanel = () => page.locator('[data-agent-create-panel]');
  const assertNoOverflow = async (label) => {
    const geometry = await page.evaluate(() => {
      const panel = document.querySelector('[data-agent-detail]');
      const panelRect = panel instanceof HTMLElement ? panel.getBoundingClientRect() : null;
      const panelOverflowChildren = panel instanceof HTMLElement && panelRect !== null
        ? Array.from(panel.querySelectorAll('*'))
          .filter((element) => element.getBoundingClientRect().right > panelRect.right + 1)
          .slice(0, 8)
          .map((element) => ({
            tag: element.tagName.toLowerCase(),
            id: element.id,
            data: Array.from(element.attributes).filter((attribute) => attribute.name.startsWith('data-')).map((attribute) => attribute.name),
            className: element.className,
            right: Math.round(element.getBoundingClientRect().right),
            panelRight: Math.round(panelRect.right),
          }))
        : [];
      return {
        documentWidth: document.documentElement.scrollWidth,
        viewportWidth: window.innerWidth,
        panelScrollWidth: panel instanceof HTMLElement ? panel.scrollWidth : null,
        panelClientWidth: panel instanceof HTMLElement ? panel.clientWidth : null,
        panelOverflowChildren,
      };
    });
    const documentOverflows = geometry.documentWidth > geometry.viewportWidth + 1;
    const panelOverflows = geometry.panelScrollWidth !== null
      && geometry.panelClientWidth !== null
      && geometry.panelScrollWidth > geometry.panelClientWidth + 1;
    if (documentOverflows || panelOverflows) {
      throw new Error(`${label} overflows horizontally (document ${geometry.documentWidth}/${geometry.viewportWidth}; panel ${geometry.panelScrollWidth}/${geometry.panelClientWidth}; children ${JSON.stringify(geometry.panelOverflowChildren)})`);
    }
  };
  // Rule cells hold long provider/model aliases: a chip wider than its own
  // cell paints over the next rule, so measure containment, not just overflow.
  const assertRuleCellsContain = async (label) => {
    const problems = await page.evaluate(() => {
      const round = (value) => Math.round(value * 10) / 10;
      const found = [];
      for (const matrix of document.querySelectorAll('[data-model-rules]')) {
        if (matrix.getBoundingClientRect().width === 0) continue;
        const name = matrix.getAttribute('data-model-rules');
        const chips = [...matrix.querySelectorAll('[data-alias-chip], [data-model-picker]')]
          .map((chip) => ({ text: chip.textContent?.trim(), rect: chip.getBoundingClientRect(), cell: chip.closest('[data-rule-cell]') }));
        for (const chip of chips) {
          const cellRect = chip.cell.getBoundingClientRect();
          if (chip.rect.width > cellRect.width + 1 || chip.rect.right > cellRect.right + 1) {
            found.push({ matrix: name, chip: chip.text, chipW: round(chip.rect.width), cellW: round(cellRect.width) });
          }
        }
        for (let i = 0; i < chips.length; i += 1) {
          for (let j = i + 1; j < chips.length; j += 1) {
            if (chips[i].cell === chips[j].cell) continue;
            const a = chips[i].rect;
            const b = chips[j].rect;
            if (a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1) {
              found.push({ matrix: name, overlap: [chips[i].text, chips[j].text] });
            }
          }
        }
      }
      return found;
    });
    if (problems.length > 0) throw new Error(`${label} rule chips escape their cell: ${JSON.stringify(problems)}`);
  };
  const openTeam = async () => {
    await page.goto(url('/settings/agents'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-team-row="lead"]', { timeout: 15_000 });
    // Alias checks need the model catalog, which arrives after the rows do.
    await page.waitForSelector('[data-team-row="reviewer"] [data-team-warning]', { timeout: 15_000 });
    await page.waitForTimeout(400);
  };
  const openProfile = async (selector) => {
    await page.locator(selector).first().click();
    await page.waitForSelector('[data-profile-editor]', { timeout: 5000 });
    await page.waitForTimeout(300);
  };
  const closeSheet = async () => {
    const back = sheet().locator('[data-agent-back]:visible').first();
    const close = sheet().locator('[data-detail-close]:visible').first();
    const control = await back.count() > 0 ? back : close;
    await control.scrollIntoViewIfNeeded();
    await control.click();
    await page.waitForSelector('[data-agent-detail]', { state: 'detached', timeout: 5000 });
  };
  // The editor is tabbed: open the tab that owns the target before scrolling to it.
  const scrollTo = async (selector) => {
    const panel = await sheet().locator(selector).first().evaluate((element) => element.closest('[data-profile-panel]')?.getAttribute('data-profile-panel') ?? null);
    if (panel !== null) await sheet().locator(`[data-profile-tab="${panel}"]`).click();
    await sheet().locator(selector).first().evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(200);
  };
  // Unsaved state: edit two frequent fields; the draft footer must announce them.
  const makeDirty = async () => {
    await sheet().locator('#profile-description').fill('Workspace lead: frames, delegates, reviews, accepts.');
    await sheet().locator('#profile-when').fill('Open a new session for multi-step engineering or review work.');
    await sheet().locator('[data-settings-draft][data-dirty="true"]').waitFor({ timeout: 3000 });
    await page.waitForTimeout(250);
  };
  const discardDraft = async () => {
    await sheet().locator('[data-settings-draft] button').filter({ hasText: /Discard|放弃/ }).first().click();
    await sheet().locator('[data-settings-draft][data-dirty="true"]').waitFor({ state: 'detached', timeout: 3000 });
  };

  async function desktop(theme) {
    await resizeViewport(1440);
    await openTeam();
    if (await page.locator('[data-team-row="reviewer"] [data-team-warning]').count() !== 1) throw new Error('missing-alias row is not flagged');
    if (await page.locator('[data-team-source="extra"] [data-team-model] button').count() !== 0) throw new Error('shadowed file must not quick-edit');
    await page.locator('#st-card-main-agents').scrollIntoViewIfNeeded();
    const dispatchable = page.locator('[data-team-row="implementer"] [data-team-dispatchable]');
    if ((await dispatchable.textContent())?.trim() === '') throw new Error('dispatchable word is missing');
    const groupOrder = await page.locator('[data-team-group]').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-team-group')));
    if (groupOrder.join(',') !== 'main,subagent') throw new Error(`unexpected group order ${groupOrder.join(',')}`);
    await shot(`profile-team-${theme}`);

    // Frequent fields: prompt pane + identity/model rail.
    await openProfile('[data-team-open="lead"]');
    await shot(`profile-editor-frequent-${theme}`);
    await makeDirty();
    await shot(`profile-editor-unsaved-${theme}`);
    await discardDraft();
    await sheet().locator('[data-profile-tab="run"]').click();
    await sheet().locator('#profile-effort').click();
    await page.waitForSelector('[role="option"]', { timeout: 3000 });
    await shot(`profile-editor-effort-open-${theme}`);
    await page.keyboard.press('Escape');
    await scrollTo('[data-profile-section="subagents"]');
    await shot(`profile-editor-subagents-${theme}`);
    await closeSheet();

    // Model rules: the long alias must stay inside its own rule column.
    await openProfile('[data-team-open="implementer"]');
    await scrollTo('[data-model-rules="self"]');
    await assertRuleCellsContain('self rules');
    await shot(`profile-rules-self-${theme}`);
    await sheet().locator('[data-profile-tab="dispatch"]').click();
    await scrollTo('[data-model-rules="spawn"]');
    await assertRuleCellsContain('spawn rules');
    await shot(`profile-rules-spawn-${theme}`);
    await closeSheet();

    // Child agents: the switch is one control and the three lists are named.
    await openProfile('[data-team-open="lead"]');
    await scrollTo('[data-profile-section="subagents"]');
    if (await sheet().locator('[data-dispatch-allowed][data-declared="true"] [data-subagent-row]').count() !== 5) throw new Error('preset list not loaded');
    if (await sheet().locator('[data-dispatch-can-spawn-mode="on"][aria-pressed="true"]').count() !== 1) throw new Error('a declared switch must read as allowed');
    await shot(`profile-dispatch-${theme}`);
    // Turning the switch off keeps the lists underneath it.
    await sheet().locator('[data-dispatch-can-spawn-mode="off"]').click();
    if (await sheet().locator('[data-dispatch-lists]').count() !== 0) throw new Error('the hard switch must retire the lists, not clear them');
    await shot(`profile-dispatch-off-${theme}`);
    await sheet().locator('[data-dispatch-can-spawn-mode="inherit"]').click();
    if (await sheet().locator('[data-dispatch-allowed][data-declared="true"] [data-subagent-row]').count() !== 5) throw new Error('restoring the switch must keep the preset list');
    // Back to the saved value, so closing the sheet does not trip the dirty guard.
    await sheet().locator('[data-dispatch-can-spawn-mode="on"]').click();
    await closeSheet();

    // Open preset domain: the scoped lease beside the wildcard must still be
    // visible and editable, not hidden by the fact that the domain is open.
    await openProfile('[data-team-row="lead-open"] [data-team-open]');
    await scrollTo('[data-profile-section="subagents"]');
    if (await sheet().locator('[data-dispatch-allowed-unset]').count() !== 1) throw new Error('an open domain must say so');
    if (await sheet().locator('[data-dispatch-allowed] [data-subagent-row="explore"]').count() !== 1) throw new Error('an open domain must still list its named leases');
    if (await sheet().locator('[data-dispatch-allowed-narrow]').count() !== 1) throw new Error('an open domain needs a way back to a list');
    await shot(`profile-dispatch-open-${theme}`);
    await closeSheet();

    // Recommendation only: the list is written, the preset list is not touched.
    await openProfile('[data-team-open="writer"]');
    await scrollTo('[data-profile-section="subagents"]');
    if (await sheet().locator('[data-dispatch-allowed][data-declared="false"]').count() !== 1) throw new Error('an undeclared preset list must read as not limited');
    if (await sheet().locator('[data-dispatch-names="preferred"] [data-dispatch-chip]').count() !== 1) throw new Error('preferred names not loaded');
    await shot(`profile-dispatch-recommend-only-${theme}`);
    await closeSheet();

    // A hard leaf shows the switch off and no lists at all.
    await openProfile('[data-team-row="migrator"] [data-team-open]');
    await scrollTo('[data-profile-section="subagents"]');
    if (await sheet().locator('[data-dispatch-can-spawn][data-declared="true"] [data-dispatch-can-spawn-mode="off"][aria-pressed="true"]').count() !== 1) throw new Error('a hard leaf must read as off');
    if (await sheet().locator('[data-dispatch-lists]').count() !== 0) throw new Error('a hard leaf must show no lists');
    await shot(`profile-dispatch-leaf-${theme}`);
    await closeSheet();

    // Save and reopen: an edited switch survives the round trip.
    await openProfile('[data-team-row="implementer"] [data-team-open]');
    await scrollTo('[data-profile-section="subagents"]');
    await sheet().locator('[data-dispatch-can-spawn-mode="off"]').click();
    await sheet().locator('[data-settings-draft] button').filter({ hasText: /Save|保存/ }).first().click();
    await sheet().locator('[data-settings-draft][data-dirty="true"]').waitFor({ state: 'detached', timeout: 5000 });
    await closeSheet();
    await openProfile('[data-team-row="implementer"] [data-team-open]');
    await sheet().locator('[data-profile-tab="dispatch"]').click();
    if (await sheet().locator('[data-dispatch-can-spawn-mode="off"][aria-pressed="true"]').count() !== 1) throw new Error('the saved switch did not come back');
    await shot(`profile-dispatch-saved-${theme}`);
    // Back to undeclared, so the helper limits below are on screen again.
    await sheet().locator('[data-dispatch-can-spawn-mode="inherit"]').click();
    await sheet().locator('[data-settings-draft] button').filter({ hasText: /Save|保存/ }).first().click();
    await sheet().locator('[data-settings-draft][data-dirty="true"]').waitFor({ state: 'detached', timeout: 5000 });
    await closeSheet();

    await openProfile('[data-team-open="implementer"]');
    if (await sheet().locator('[data-profile-diagnostic="shadows"] [data-shadowed-file]').count() !== 2) throw new Error('shadowed files not listed');
    await shot(`profile-diag-shadows-${theme}`);
    await scrollTo('[data-profile-section="model-profiles"]');
    await shot(`profile-editor-model-profiles-${theme}`);
    await scrollTo('[data-profile-section="advanced"]');
    await shot(`profile-editor-advanced-${theme}`);
    await sheet().locator('[data-profile-tab="dispatch"]').click();
    await scrollTo('[data-model-rules="spawn"]');
    if (await sheet().locator('[data-alias-chips="spawn-allowed-models"] [data-alias-chip]').count() !== 2) throw new Error('spawn constraints not loaded');
    await shot(`profile-editor-spawn-${theme}`);
    await sheet().locator('[data-profile-mode="raw"]').click();
    await sheet().locator('[data-profile-raw] textarea').waitFor({ timeout: 5000 });
    await shot(`profile-editor-raw-${theme}`);
    await closeSheet();

    // Diagnostics: an alias the catalog lacks, then a file that does not run.
    await openProfile('[data-team-open="reviewer"]');
    if (await sheet().locator('[data-profile-diagnostic="aliasMissing"]').count() === 0) throw new Error('alias diagnostic missing');
    await shot(`profile-diag-alias-${theme}`);
    await closeSheet();
    await openProfile('[data-team-source="extra"] [data-team-open]');
    if (await sheet().locator('[data-profile-diagnostic="shadowedBy"]').count() === 0) throw new Error('shadow diagnostic missing');
    await shot(`profile-diag-shadowed-${theme}`);
    await closeSheet();
    await openProfile('[data-team-row="general"] [data-team-open]');
    await shot(`profile-diag-builtin-modified-${theme}`);
    await closeSheet();

    // External engine + main expression; the engine picker reads GET /executors.
    await openProfile('[data-team-open="implementer-grok"]');
    await sheet().locator('[data-profile-tab="run"]').click();
    await sheet().locator('#profile-engine').click();
    await page.waitForSelector('[role="option"]', { timeout: 3000 });
    await shot(`profile-engine-catalog-${theme}`);
    await page.keyboard.press('Escape');
    await shot(`profile-external-engine-${theme}`);
    await scrollTo('[data-profile-section="tools"]');
    if (await sheet().locator('[data-profile-field="tools"][data-field-applicability="ignored"]').count() !== 1) throw new Error('ignored tools not marked');
    await shot(`profile-external-ignored-${theme}`);
    await closeSheet();
    await openProfile('[data-team-open="agent"]');
    await scrollTo('[data-profile-field="main"]');
    await shot(`profile-main-builtin-${theme}`);
    await closeSheet();

    // New profile: copy (default), template, blank with a taken name.
    await page.locator('[data-profile-new]').click();
    await page.waitForSelector('[data-agent-create]', { timeout: 5000 });
    await shot(`profile-new-copy-${theme}`);
    await createPanel().locator('[data-new-start="blank"]').click();
    await createPanel().locator('#new-profile-name').fill('reviewer');
    await page.waitForTimeout(200);
    await shot(`profile-new-blank-taken-${theme}`);
    await createPanel().locator('#new-profile-name').fill('');
    await createPanel().getByRole('button', { name: /^(Close|关闭)$/ }).first().click();
    await page.locator('[role="alertdialog"] button').filter({ hasText: /Discard|丢弃/ }).first().click({ timeout: 2000 }).catch(() => undefined);
    await page.waitForSelector('[data-agent-create]', { state: 'detached', timeout: 5000 });
  }

  async function mobile(theme) {
    await resizeViewport(390);
    await openTeam();
    await assertNoOverflow('team view at 390');
    await shot(`profile-team-390-${theme}`);
    await openProfile('[data-team-open="lead"]');
    await assertNoOverflow('editor at 390');
    await shot(`profile-editor-390-${theme}`);
    await scrollTo('[data-profile-field="description"]');
    await shot(`profile-editor-identity-390-${theme}`);
    await makeDirty();
    await shot(`profile-editor-unsaved-390-${theme}`);
    await discardDraft();
    await scrollTo('[data-profile-section="subagents"]');
    await assertNoOverflow('child agents at 390');
    await shot(`profile-editor-subagents-390-${theme}`);
    await sheet().locator('[data-dispatch-can-spawn-mode="off"]').click();
    await shot(`profile-dispatch-off-390-${theme}`);
    await sheet().locator('[data-dispatch-can-spawn-mode="inherit"]').click();
    await assertNoOverflow('child agent lists at 390');
    await scrollTo('[data-model-rules="spawn"]');
    await assertRuleCellsContain('spawn rules at 390');
    await discardDraft();
    await scrollTo('[data-profile-section="advanced"]');
    await assertNoOverflow('advanced at 390');
    await shot(`profile-editor-advanced-390-${theme}`);
    await closeSheet();
    await openProfile('[data-team-open="reviewer"]');
    await shot(`profile-diag-alias-390-${theme}`);
    await closeSheet();
    await page.locator('[data-profile-new]').click();
    await page.waitForSelector('[data-agent-create]', { timeout: 5000 });
    await assertNoOverflow('new profile at 390');
    await shot(`profile-new-390-${theme}`);
    await createPanel().getByRole('button', { name: /^(Close|关闭)$/ }).first().click();
    // A copy start is a draft already; the leave guard asks before dropping it.
    await page.locator('[role="alertdialog"] button').filter({ hasText: /Discard|丢弃/ }).first().click({ timeout: 2000 }).catch(() => undefined);
    await page.waitForSelector('[data-agent-create]', { state: 'detached', timeout: 5000 });
    await resizeViewport(1440);
  }

  return async function scenarioProfileEditor() {
    // Theme and width come from the job (registry `matrix`): `desktop` is the
    // 1440 pass, `mobile` the 390 one, each in its own fresh context.
    const { theme, width } = view;
    if (width === 1440) {
      await desktop(theme);
      return;
    }
    await mobile(theme);
  };
}
