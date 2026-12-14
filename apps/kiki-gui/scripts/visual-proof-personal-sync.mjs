import { join } from 'node:path';

import { FIXTURE_TOKEN } from './fixture-server.mjs';

const AUTH_HEADERS = { authorization: `Bearer ${FIXTURE_TOKEN}` };

async function setPersonalSyncMode(page, serverUrl, mode) {
  const res = await page.request.post(new URL('/__control', serverUrl).href, {
    headers: AUTH_HEADERS,
    data: { action: 'personal_sync_set', mode },
  });
  const body = await res.json();
  if (!res.ok() || body.code !== 0) {
    throw new Error(`Failed to switch personal sync fixture to ${mode}: ${body.msg}`);
  }
}

async function normalizeViewport(page, view) {
  if (view.viewport === 'wide') {
    await page.setViewportSize({ width: 1280, height: 800 });
  }
}

async function assertNoHorizontalOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (metrics.scrollWidth > metrics.innerWidth + 1) {
    throw new Error(`Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`);
  }
}

async function reloadAndWait(ctx, mode, selector) {
  const { page, view, serverUrl } = ctx;
  await normalizeViewport(page, view);
  await setPersonalSyncMode(page, serverUrl, mode);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-settings-page-title]', { timeout: 15_000 });
  await page.waitForSelector(selector, { timeout: 15_000 });
  await page.waitForTimeout(180);
  await assertNoHorizontalOverflow(page, `${mode}:${view.viewport}`);
}

async function scrollSettingsTop(page) {
  await page.evaluate(() => {
    for (const el of document.querySelectorAll('*')) {
      if (el instanceof HTMLElement && el.scrollTop > 0) {
        el.scrollTop = 0;
      }
    }
    window.scrollTo(0, 0);
  });
}

async function setupSteady(ctx) {
  const { page, view, outputDir } = ctx;
  await reloadAndWait(ctx, 'steady', '[data-devices-steady]');

  // Confirm attention panel occupies 0px when there are no conflicts/invalid/external items.
  const attentionCount = await page.locator('[data-devices-attention]').count();
  if (attentionCount !== 0) {
    throw new Error(`Expected 0 attention panels in steady state, found ${attentionCount}`);
  }

  // Capture Add Device QR dialog.
  await page.locator('[data-devices-add-trigger]').click();
  await page.waitForSelector('[data-devices-invite-qr]', { timeout: 10_000 });
  await page.waitForTimeout(160);
  await page.screenshot({
    path: join(outputDir, `devices-invite-dialog-${view.theme}-${view.locale}-${view.viewport}.png`),
  });
  await page.locator('[data-devices-invite-close]').click();
  await page.waitForSelector('[data-devices-invite-dialog]', { state: 'detached', timeout: 5_000 });

  // Capture expanded exceptions + credentials + scrolled state, then restore clean resting state for the primary screenshot.
  await page.locator('[data-devices-exceptions-fold] > summary').click();
  await page.locator('[data-devices-credentials-fold] > summary').click();
  await page.waitForTimeout(160);
  await page.locator('[data-devices-credentials-fold]').scrollIntoViewIfNeeded();
  await page.waitForTimeout(120);
  await assertNoHorizontalOverflow(page, `steady-expanded:${view.viewport}`);
  await page.screenshot({
    path: join(outputDir, `devices-steady-expanded-${view.theme}-${view.locale}-${view.viewport}.png`),
  });

  // Collapse back, expand the offline remote device row briefly to capture per-space status details, then restore resting top shot.
  await page.locator('[data-devices-exceptions-fold] > summary').click();
  await page.locator('[data-devices-credentials-fold] > summary').click();
  await scrollSettingsTop(page);
  const labToggle = page.locator('[data-device-row="3344556677889900aabbccddeeff1122"] button').first();
  if ((await labToggle.count()) > 0) {
    await labToggle.click();
    await page.waitForSelector('[data-device-space-entry="3344556677889900aabbccddeeff1122:main"]', { timeout: 5_000 });
    await page.waitForTimeout(120);
    await assertNoHorizontalOverflow(page, `steady-device-spaces:${view.viewport}`);
    await page.screenshot({
      path: join(outputDir, `devices-device-spaces-${view.theme}-${view.locale}-${view.viewport}.png`),
    });
    await labToggle.click();
  }
  await scrollSettingsTop(page);
  await page.waitForTimeout(140);
}

async function setupAttention(ctx) {
  const { page, view, outputDir } = ctx;
  await reloadAndWait(ctx, 'attention', '[data-devices-attention]');
  await page.waitForSelector('[data-devices-join-requests]', { timeout: 10_000 });

  // Verify initial_divergence conflict disables restore_version and shows explicit no-base hint
  const noBaseConflictBtn = page.locator('[data-device-conflict="cfg:models-toml"] button').first();
  if ((await noBaseConflictBtn.count()) > 0) {
    await noBaseConflictBtn.click();
    await page.waitForSelector('[data-conflict-no-base-hint="cfg:models-toml"]', { timeout: 5_000 });
    const restoreDisabled = await page.locator('[data-device-conflict="cfg:models-toml"] [data-conflict-resolve="restore_version"]').isDisabled();
    if (!restoreDisabled) {
      throw new Error('Expected restore_version button to be disabled for initial_divergence conflict');
    }
  }
  await page.waitForTimeout(160);
  await assertNoHorizontalOverflow(page, `attention:${view.viewport}`);

  // Also capture scrolled-down view showing the initial_divergence disabled restore + invalid file + external asset clearly.
  const attentionEl = page.locator('[data-devices-attention]');
  await attentionEl.scrollIntoViewIfNeeded();
  await page.waitForTimeout(140);
  await page.screenshot({
    path: join(outputDir, `devices-attention-detail-${view.theme}-${view.locale}-${view.viewport}.png`),
  });

  // Scroll back to top for the primary overview (pending apply + pending uploads) + pending join request (real 6-digit SAS) shot.
  await scrollSettingsTop(page);
  await page.waitForTimeout(140);
}

async function setupOnboarding(ctx) {
  const { page, view, outputDir } = ctx;
  await reloadAndWait(ctx, 'onboarding', '[data-devices-onboarding]');

  // Capture the "Join existing device" tab as an extra screenshot, then return to "Enable sync".
  const joinTab = page.locator('[data-devices-onboard-tab="join"]');
  await joinTab.click();
  await page.waitForSelector('[data-devices-join-form]', { timeout: 5_000 });
  await page.waitForTimeout(140);
  await assertNoHorizontalOverflow(page, `onboarding-join:${view.viewport}`);
  await page.screenshot({
    path: join(outputDir, `devices-onboarding-join-${view.theme}-${view.locale}-${view.viewport}.png`),
  });

  const initTab = page.locator('[data-devices-onboard-tab="enable"]');
  await initTab.click();
  await page.waitForSelector('[data-devices-init-form]', { timeout: 5_000 });
  await page.waitForTimeout(120);
}

async function setupPendingJoin(ctx) {
  const { page, view, outputDir } = ctx;
  // First capture awaiting_approval with real 6-digit pendingSasCode.
  await reloadAndWait(ctx, 'awaiting_approval', '[data-devices-join-waiting]');
  const sasText = (await page.locator('[data-devices-join-sas]').textContent())?.trim();
  if (sasText !== '612 904') {
    throw new Error(`Expected 6-digit SAS "612 904" in awaiting_approval, got ${JSON.stringify(sasText)}`);
  }
  await page.screenshot({
    path: join(outputDir, `devices-join-waiting-${view.theme}-${view.locale}-${view.viewport}.png`),
  });

  // Then switch to awaiting_confirm preview (with spaces list).
  await reloadAndWait(ctx, 'pending_join', '[data-devices-join-preview]');
  await page.waitForSelector('[data-devices-preview-spaces]', { timeout: 5_000 });
}

export default {
  name: 'personal-sync',
  scenario: 'complex-timeline',
  vite: true,
  deviceScaleFactor: 2,
  routes: [
    {
      name: 'devices-steady',
      path: '/settings/devices',
      waitFor: ['[data-settings-page-title]'],
      setup: setupSteady,
    },
    {
      name: 'devices-attention',
      path: '/settings/devices',
      waitFor: ['[data-settings-page-title]'],
      setup: setupAttention,
    },
    {
      name: 'devices-onboarding',
      path: '/settings/devices',
      waitFor: ['[data-settings-page-title]'],
      setup: setupOnboarding,
    },
    {
      name: 'devices-pending-join',
      path: '/settings/devices',
      waitFor: ['[data-settings-page-title]'],
      setup: setupPendingJoin,
    },
  ],
  matrix: {
    themes: ['light'],
    locales: ['zh'],
    viewports: ['wide', 'narrow'],
  },
};
