import assert from 'node:assert/strict';
import { join } from 'node:path';

const session = '/s/session_fixture_branch_merged';
const agent = 'branch-open';
async function walk({ page, outputDir, route }) {
  const split = route.name === 'split';
  const capture = name => page.screenshot({ animations: 'disabled', path: join(outputDir, `${route.name}-${name}.png`) });
  await page.setViewportSize({ width: split ? 1840 : 1500, height: 980 });
  page.setDefaultTimeout(12000);
  try {
    const headers = { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true' };
    // Fixture-server's mutable queue belongs to main, unlike these agent transcript seeds.
    const holdPath = '**/sessions/session_fixture_branch_merged/prompts/release-0:hold*';
    await page.route(holdPath, request => request.fulfill({
      headers, json: { code: 0, msg: 'ok', data: { prompt_id: 'release-0', held: request.request().postDataJSON().held } },
    }));
    if (split) {
      await page.route('**/sessions/session_fixture_branch_merged:branch*', request => request.fulfill({
        headers,
        json: { code: 0, msg: 'ok', data: { agent_id: agent, session_id: 'session_fixture_branch_merged', seed: 'fresh', parent_agent_id: 'main', tools_locked: false } },
      }));
      await page.locator('[data-header-fork-trigger]').click();
      await page.locator('[data-fork-popover-branch-input]').fill('Release notes draft');
      await page.locator('[data-fork-popover-action="branch-split"]').click();
    }
    const pane = page.locator(split ? `[data-agent-tab-workspace="${agent}"]` : '.conversation-center');
    await pane.getByText('Which changes should go in the release notes?', { exact: false }).first().waitFor();
    const tray = pane.locator('[data-needs-you-tray]');
    if (split) assert.equal(await tray.count(), 0);
    else {
      if (!(await tray.isVisible())) await pane.locator('[data-needs-you-banner]').click();
      await tray.waitFor();
    }
    await (split ? pane : tray).locator('[data-approval-id="approve-release"]').waitFor();
    assert.equal(await pane.locator('[data-approval-id="approve-release"]').count(), 1);
    await capture('interaction');
    if (!split) await pane.locator('[data-needs-you-back]').click();
    const toggle = pane.locator('[data-header-toggle="queue"]');
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    const rows = pane.locator('[data-queue-item]');
    await rows.last().waitFor();
    assert.equal(await rows.count(), 2);
    assert.equal(await pane.locator('[data-prompt-queued]').count(), 0);
    await capture('queue');
    await rows.first().hover();
    const held = page.waitForResponse(holdPath);
    await rows.first().getByRole('button', { name: /edit/i }).first().click();
    const response = await held;
    assert.equal(new URL(response.url()).searchParams.get('agent_id'), agent);
    assert.equal(response.request().postDataJSON().held, true);
    await response.finished();
    await pane.locator('[data-queue-edit-banner]').waitFor();
    await capture('edit');
  } catch (error) {
    await capture('failure');
    throw error;
  }
}

async function rewrite({ page, outputDir }) {
  await page.setViewportSize({ width: 1500, height: 980 });
  const pane = page.locator('.conversation-center');
  await pane.getByText('Which platforms did the offline check cover?', { exact: false }).first().hover();
  await page.screenshot({ path: join(outputDir, 'rewrite-actions.png'), animations: 'disabled' });
  assert.equal(await pane.locator('[data-block-id="user-inherited"] [data-row-action="edit"]').count(), 0);
  assert.equal(await pane.locator('[data-row-action="edit"]').count(), 1, 'branch edit eligibility');
  assert.equal(await pane.locator('[data-row-action="regenerate"]').count(), 1, 'branch regeneration eligibility');
  assert.equal(await pane.locator('[data-row-action="fork"]').count(), 0);
  await pane.locator('[data-row-action="edit"]').click();
  const editor = pane.locator('[data-edit-editor]');
  await editor.waitFor();
  assert.match(await editor.evaluate(el => el.querySelector('textarea')?.value ?? el.innerText), /Which platforms did the offline check cover/);
}

export default {
  name: 'branch-conversation', scenario: 'branch-conversation', vite: true,
  routes: [
    { name: 'routed', path: `${session}/agent/${agent}`, setup: walk },
    { name: 'split', path: session, setup: walk },
    { name: 'rewrite', path: `${session}/agent/branch-merged`, setup: rewrite },
  ],
  matrix: { themes: ['light'], locales: ['en'], viewports: ['wide'] },
};
