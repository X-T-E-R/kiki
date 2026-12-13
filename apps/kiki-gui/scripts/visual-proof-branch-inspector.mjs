import { join } from 'node:path';
import assert from 'node:assert/strict';

const session = '/s/session_fixture_branch_merged';
const branch = `${session}/agent/branch-open`;

async function walk({ page, outputDir }) {
  await page.setViewportSize({ width: 1840, height: 1010 });
  page.setDefaultTimeout(9500);
  const rail = async (agent) => {
    await page.locator(`[data-inspector-agent="${agent}"]`).waitFor();
    assert.equal(await page.locator('[data-inspector-agent]').count(), 1);
  };
  const row = (id) => page.locator(`[data-session-rail] [data-agent-tree] [data-agent-id="${id}"]`);
  const tab = (id) => page.locator(`[role=tab][data-preview-tab-key="panel:${id}"]`);
  const center = page.locator('.conversation-center');
  const capture = (name) => page.screenshot({ path: join(outputDir, `${name}.png`) });
  try {
    await rail('main');
    await page.locator('[data-branch-row="branch-open"]').click();
    await rail('branch-open');
    assert.equal(await page.locator('[data-rail-locate]').count(), 0);
    await row('reviewer').click();
    await rail('reviewer');
    await tab('reviewer').waitFor();
    await row('tester').click();
    await rail('tester');
    await tab('tester').waitFor();
    assert.equal(new URL(page.url()).pathname, branch);
    await capture('nested');
    await page.locator('[data-rail-owner] [data-agent-id="reviewer"]').click();
    await rail('reviewer');
    await page.locator('[data-rail-owner] [data-agent-id="branch-open"]').click();
    await rail('branch-open');
    for (const selector of ['[data-composer-input]', '[data-transcript-scroll]', 'h1']) {
      await tab('reviewer').click();
      await rail('reviewer');
      await center.locator(selector).first().click({ position: { x: 20, y: 8 } });
      await rail('branch-open');
      if (selector === 'h1') await center.locator('[data-composer-input]').first().click();
    }
    await tab('reviewer').press('Enter');
    await rail('reviewer');
    await tab('tester').click();
    await rail('tester');
    await center.locator('[data-composer-input]').first().click();
    await rail('branch-open');
    await page.locator('[data-branches-more]').click();
    await page.locator('[data-branch-row="branch-merged"]').click();
    await rail('branch-merged');
    await row('other-worker').waitFor();
    assert.equal(await page.locator('[data-branches-more]').count(), 0);
    await page.goBack();
    await rail('branch-open');
    await page.goForward();
    await rail('branch-merged');
    await row('other-worker').click();
    await rail('other-worker');
    await page.locator('[data-branch-row="branch-merged"]').waitFor();
    await page.locator('[data-branches-back-to-main]').click();
    await rail('main');
    assert.equal(new URL(page.url()).pathname, session);
  } catch (error) {
    await capture('failure');
    throw error;
  }
}

async function mobile({ page, outputDir }) {
  await page.setViewportSize({ width: 414, height: 865 });
  page.setDefaultTimeout(9500);
  const sessionOnly = (url) => !url.searchParams.has('agent');
  await page.locator('[data-rail-toggle]').first().click();
  await page.locator('[data-mobile-inspector-drawer] [data-branch-row="branch-open"]').click();
  await page.waitForURL((url) => url.searchParams.get('agent') === 'branch-open');
  await page.getByText('Drafted three bullet points covering the patch upgrade.').first().waitFor();
  await page.screenshot({ path: join(outputDir, 'mobile-branch.png') });
  await page.goBack();
  await page.waitForURL(sessionOnly);
  await page.locator('[data-agent-open="editor"]').first().click();
  await page.waitForURL((url) => url.searchParams.get('agent') === 'editor');
  await page.getByText('Copy editor complete.').first().waitFor();
  await page.locator('[data-preview-collapse]').click();
  await page.waitForURL(sessionOnly);
}

export default {
  name: 'branch-inspector', scenario: 'branch-merged', vite: true,
  routes: [
    { name: 'branch', path: session, waitFor: ['[data-session-rail]'], setup: walk },
    { name: 'mobile', path: '/m/c/local/session_fixture_branch_merged', setup: mobile },
  ],
  matrix: { themes: ['light'], locales: ['en'], viewports: ['wide'] },
};
