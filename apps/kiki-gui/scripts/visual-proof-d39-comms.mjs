/**
 * @2x visual & geometric proof for D39 calm timeline communication, borderless
 * distinct-color collapsible peer & `AgentNotify` bubbles, KaTeX math, unified
 * persona `SendMessage` speech, sidebar persona conversation visibility, and
 * dual-mode persona sorting (`name` fixed/draggable vs `activity`).
 *
 * Uses strictly ephemeral random ports (`port: 0`) so any live preview server
 * on 18790/18791 is never disturbed.
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from 'playwright';

import { FIXTURE_TOKEN, startFixtureServer } from './fixture-server.mjs';
import { SID_D39, SID_NIA_HOME, SID_SCIENTIST_HOME } from '../fixtures/d39-calm-comms.scenario.mjs';
import { settlePage } from './lib/settle-page.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const OUT = resolve(process.env.KIKI_PROOF_OUTPUT_DIR ?? join(ROOT, '.tmp', 'visual-proof', 'd39-calm-comms'));
await mkdir(OUT, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function startDistServer(distDir) {
  const server = createServer((req, res) => {
    const rawPath = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const candidate = normalize(join(distDir, rawPath));
    const file = candidate.startsWith(distDir) && existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(distDir, 'index.html');
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    createReadStream(file).pipe(res);
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done(server));
  });
}

const fixture = await startFixtureServer({ port: 0, scenario: 'd39-calm-comms' });
const fixtureOrigin = `http://127.0.0.1:${fixture.http.address().port}`;
const distServer = await startDistServer(DIST);
const webOrigin = `http://127.0.0.1:${distServer.address().port}`;
const browser = await chromium.launch({ args: ['--no-proxy-server'] });

const report = { checks: {}, workbench: {}, files: [] };

try {
  // 1. Desktop 1440x1080 @2x — Message View, Process View, Collapsible Peer/AgentNotify, Sidebar & Dark Mode
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1080 },
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  });
  await context.addInitScript(() => {
    localStorage.setItem('kiki.locale', 'zh');
  });
  const page = await context.newPage();
  const sessionUrl = `${webOrigin}/s/${SID_D39}?server=${encodeURIComponent(fixtureOrigin)}&token=${FIXTURE_TOKEN}`;
  await page.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-transcript-scroll]', { timeout: 20_000 });
  await page.waitForSelector('[data-message-handoff]', { timeout: 20_000 });
  await page.waitForSelector('.katex', { timeout: 20_000 });
  await settlePage(page, { parkPointer: false, waitMs: 450 });

  // Message View default check
  const msgCollapsedMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const humanBubbles = [...scroll.querySelectorAll('.bg-bubble-user')];
    const peerDialogs = [...scroll.querySelectorAll('[data-peer-dialog]')];
    const handoffRows = [...scroll.querySelectorAll('[data-message-handoff]')];
    const katexNodes = [...scroll.querySelectorAll('.katex')];
    const katexDisplayNodes = [...scroll.querySelectorAll('.katex-display')];
    const botTexts = [...scroll.querySelectorAll('[data-message-text]')];
    const botLeft = botTexts[0]?.getBoundingClientRect().left ?? null;
    const handoffTextLefts = handoffRows.map((row) => {
      const btn = row.querySelector('[data-comm-toggle]');
      return btn ? Math.round(btn.getBoundingClientRect().left + 6) : null;
    });
    const icons = handoffRows.map((row) => row.querySelector('[data-icon]')?.getAttribute('data-icon'));
    const peerHasEnvelopeLeak = peerDialogs.some((el) => {
      const txt = el.querySelector('[data-source-block-id]')?.textContent ?? '';
      return txt.includes('Message from thread') || txt.includes('Message from agent');
    });
    return {
      humanBubbleCount: humanBubbles.length,
      peerDialogCount: peerDialogs.length,
      peerHasPeerBg: peerDialogs.every((el) => el.classList.contains('bg-bubble-peer')),
      peerHasHumanBg: peerDialogs.some((el) => el.classList.contains('bg-bubble-user')),
      peerHasLegacyHeader: scroll.querySelectorAll('[data-peer-dialog-header]').length,
      peerHasEnvelopeLeak,
      collapsibleToggles: scroll.querySelectorAll('[data-peer-dialog] [data-collapsible-toggle]').length,
      handoffCount: handoffRows.length,
      icons,
      katexCount: katexNodes.length,
      katexDisplayCount: katexDisplayNodes.length,
      preservesCurrency: (scroll.textContent ?? '').includes('$10 and $20'),
      hasSentToReceipt: (scroll.textContent ?? '').includes('已发往'),
      botLeft: botLeft === null ? null : Math.round(botLeft),
      handoffTextLefts,
    };
  });
  report.checks.messageCollapsed = msgCollapsedMetrics;
  if (
    msgCollapsedMetrics.humanBubbleCount !== 2 ||
    msgCollapsedMetrics.peerDialogCount !== 3 ||
    !msgCollapsedMetrics.peerHasPeerBg ||
    msgCollapsedMetrics.peerHasHumanBg ||
    msgCollapsedMetrics.peerHasLegacyHeader !== 0 ||
    msgCollapsedMetrics.peerHasEnvelopeLeak ||
    msgCollapsedMetrics.collapsibleToggles < 2 ||
    msgCollapsedMetrics.handoffCount !== 3 ||
    msgCollapsedMetrics.katexCount < 5 ||
    msgCollapsedMetrics.katexDisplayCount < 2 ||
    !msgCollapsedMetrics.preservesCurrency ||
    msgCollapsedMetrics.hasSentToReceipt
  ) {
    throw new Error(`Message View collapsed contract failed: ${JSON.stringify(msgCollapsedMetrics)}`);
  }

  const msgCollapsedPath = join(OUT, 'd39-gui-message-collapsed@2x.png');
  await page.screenshot({ path: msgCollapsedPath });
  report.files.push(msgCollapsedPath);

  // Switch to Process View (`过程`) and scroll to top to inspect human bubble + short peer + long collapsed ThreadSend & AgentNotify
  const processBtn = page.locator('[data-timeline-view-option="process"]').first();
  await processBtn.click();
  await page.waitForSelector('[data-history-fold]', { timeout: 15_000 });
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = 0;
  });
  await page.waitForSelector('.katex', { timeout: 15_000 });
  await settlePage(page, { parkPointer: false, waitMs: 400 });

  const procCollapsedMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const humanBubbles = [...scroll.querySelectorAll('.bg-bubble-user')];
    const peerDialogs = [...scroll.querySelectorAll('[data-peer-dialog]')];
    const agentDialogs = [...scroll.querySelectorAll('[data-peer-dialog="agent"]')];
    const folds = [...scroll.querySelectorAll('[data-history-fold]')];
    const inboundComms = [...scroll.querySelectorAll('[data-inbound-comm]')];
    const legacyCompressed = [...scroll.querySelectorAll('[data-process-send-message]')];
    const messageRows = [...scroll.querySelectorAll('[data-message-row]')];
    const exposedMessageRows = messageRows.filter((el) => el.closest('[data-history-fold]') === null);
    const failedBadges = [...scroll.querySelectorAll('[data-history-fold-failed]')];
    const katexNodes = [...scroll.querySelectorAll('.katex')];
    const katexDisplayNodes = [...scroll.querySelectorAll('.katex-display')];
    const collapsibleToggles = [...scroll.querySelectorAll('[data-peer-dialog] [data-collapsible-toggle]')];
    const collapsedFades = [...scroll.querySelectorAll('[data-peer-dialog] .collapsed-content-fade')];
    const userBg = humanBubbles[0] ? getComputedStyle(humanBubbles[0]).backgroundColor : null;
    const peerBg = peerDialogs[0] ? getComputedStyle(peerDialogs[0]).backgroundColor : null;
    const peerBorder = peerDialogs[0] ? getComputedStyle(peerDialogs[0]).borderTopWidth : null;
    return {
      humanBubbleCount: humanBubbles.length,
      peerDialogCount: peerDialogs.length,
      agentDialogCount: agentDialogs.length,
      peerHasHumanBg: peerDialogs.some((el) => el.classList.contains('bg-bubble-user')),
      peerHasLegacyHeader: scroll.querySelectorAll('[data-peer-dialog-header]').length,
      collapsibleToggleCount: collapsibleToggles.length,
      collapsedFadeCount: collapsedFades.length,
      userBg,
      peerBg,
      distinctBubbleBg: userBg !== null && peerBg !== null && userBg !== peerBg,
      peerBorder,
      foldCount: folds.length,
      failedBadgeCount: failedBadges.length,
      inboundCommCount: inboundComms.length,
      legacyCompressedCount: legacyCompressed.length,
      exposedMessageRows: exposedMessageRows.length,
      katexCount: katexNodes.length,
      katexDisplayCount: katexDisplayNodes.length,
      preservesCurrency: (scroll.textContent ?? '').includes('$10 and $20'),
    };
  });
  report.checks.processCollapsed = procCollapsedMetrics;
  if (
    procCollapsedMetrics.humanBubbleCount !== 2 ||
    procCollapsedMetrics.peerDialogCount !== 3 ||
    procCollapsedMetrics.agentDialogCount !== 1 ||
    procCollapsedMetrics.peerHasHumanBg ||
    procCollapsedMetrics.peerHasLegacyHeader !== 0 ||
    procCollapsedMetrics.collapsibleToggleCount < 2 ||
    procCollapsedMetrics.collapsedFadeCount < 2 ||
    !procCollapsedMetrics.distinctBubbleBg ||
    procCollapsedMetrics.legacyCompressedCount !== 0 ||
    procCollapsedMetrics.exposedMessageRows < 2 ||
    procCollapsedMetrics.katexCount < 5 ||
    procCollapsedMetrics.katexDisplayCount < 2 ||
    !procCollapsedMetrics.preservesCurrency
  ) {
    throw new Error(`Process View collapsed contract failed: ${JSON.stringify(procCollapsedMetrics)}`);
  }

  const procLightPath = join(OUT, 'd39-gui-process-peer-bubble-light@2x.png');
  await page.screenshot({ path: procLightPath });
  report.files.push(procLightPath);

  // Click `展开全文` on the long ThreadSend bubble, verify expansion & `收起`, then capture expanded proof
  const firstPeerToggle = page.locator('[data-peer-dialog="thread"] [data-collapsible-toggle]').first();
  const targetBlockId = await firstPeerToggle.evaluate(
    (el) => el.closest('[data-block-id]')?.getAttribute('data-block-id') ?? null,
  );
  await firstPeerToggle.scrollIntoViewIfNeeded();
  await firstPeerToggle.click();
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const expandedCheck = await page.evaluate((blockId) => {
    const row = blockId ? document.querySelector(`[data-block-id="${blockId}"]`) : null;
    const content = row?.querySelector('[data-collapsible-content]') ?? null;
    const showLessBtn = row?.querySelector('[data-collapsible-toggle][aria-expanded="true"]') ?? null;
    return {
      blockId,
      isExpanded: content !== null && !content.className.includes('max-h-36') && !content.className.includes('collapsed-content-fade'),
      hasShowLess: showLessBtn !== null,
      showLessText: showLessBtn?.textContent?.trim() ?? null,
    };
  }, targetBlockId);
  report.checks.peerBubbleExpanded = expandedCheck;
  if (!expandedCheck.isExpanded || !expandedCheck.hasShowLess) {
    throw new Error(`Peer bubble expand failed: ${JSON.stringify(expandedCheck)}`);
  }
  const procPeerExpandedPath = join(OUT, 'd39-gui-process-peer-bubble-expanded@2x.png');
  await page.screenshot({ path: procPeerExpandedPath });
  report.files.push(procPeerExpandedPath);

  // Collapse back via `收起`
  await page.locator(`[data-block-id="${targetBlockId}"] [data-collapsible-toggle][aria-expanded="true"]`).click();
  await settlePage(page, { parkPointer: false, waitMs: 250 });

  // Dark theme proof via real kiki.settings theme='dark' (so Inkstone skin tokens apply cleanly)
  const darkCtx = await browser.newContext({
    viewport: { width: 1440, height: 1080 },
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  });
  await darkCtx.addInitScript(() => {
    localStorage.setItem('kiki.locale', 'zh');
    localStorage.setItem('kiki.settings', JSON.stringify({ theme: 'dark' }));
  });
  const darkPage = await darkCtx.newPage();
  await darkPage.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
  await darkPage.waitForSelector('[data-transcript-scroll]', { timeout: 20_000 });
  await darkPage.locator('[data-timeline-view-option="process"]').first().click();
  await darkPage.waitForSelector('[data-history-fold]', { timeout: 15_000 });
  await darkPage.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = 0;
  });
  await darkPage.waitForSelector('.katex', { timeout: 15_000 });
  await settlePage(darkPage, { parkPointer: false, waitMs: 350 });
  const darkColors = await darkPage.evaluate(() => {
    const user = document.querySelector('.bg-bubble-user');
    const peer = document.querySelector('[data-peer-dialog]');
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      userBg: user ? getComputedStyle(user).backgroundColor : null,
      peerBg: peer ? getComputedStyle(peer).backgroundColor : null,
    };
  });
  report.checks.darkThemeBubbles = darkColors;
  if (
    darkColors.theme !== 'dark' ||
    !darkColors.userBg ||
    !darkColors.peerBg ||
    darkColors.userBg === darkColors.peerBg ||
    darkColors.peerBg === procCollapsedMetrics.peerBg
  ) {
    throw new Error(`Dark theme bubble contrast check failed: ${JSON.stringify(darkColors)}`);
  }
  const procDarkPath = join(OUT, 'd39-gui-process-peer-bubble-dark@2x.png');
  await darkPage.screenshot({ path: procDarkPath });
  report.files.push(procDarkPath);
  await darkCtx.close();

  // Sidebar checks: (1) non-empty persona homeSessionId visible in 会话; (2) dual-mode persona sort & drag reorder; (3) PersonaConversationSwitcher >8 scrollable rows
  const expandAllPersonasBtn = page.locator('[data-sidebar-personas-more="more"]');
  if ((await expandAllPersonasBtn.count()) > 0 && (await expandAllPersonasBtn.isVisible())) {
    await expandAllPersonasBtn.click();
    await settlePage(page, { parkPointer: false, waitMs: 250 });
  }
  const sidebarNameMetrics = await page.evaluate(({ niaHome, scientistHome }) => {
    const personaRows = [...document.querySelectorAll('[data-sidebar-persona-row]')].map((el) =>
      el.getAttribute('data-sidebar-persona-row'),
    );
    const sidebarText = document.querySelector('#app-sidebar')?.textContent ?? '';
    const hasNiaHome = sidebarText.includes('微信消息梳理与待办分派') || document.querySelector(`a[href*="${niaHome}"]`) !== null;
    const hasScientistHome = sidebarText.includes('NB-Corp/gpt-with-taste 冲千星专项') || document.querySelector(`a[href*="${scientistHome}"]`) !== null;
    const sortCurrent = document.querySelector('[data-persona-sort-trigger]')?.getAttribute('data-persona-sort-current') ?? null;
    return { personaRows, hasNiaHome, hasScientistHome, sortCurrent };
  }, { niaHome: SID_NIA_HOME, scientistHome: SID_SCIENTIST_HOME });
  report.checks.sidebarNameMode = sidebarNameMetrics;
  if (
    sidebarNameMetrics.personaRows.length < 6 ||
    !sidebarNameMetrics.hasNiaHome ||
    !sidebarNameMetrics.hasScientistHome ||
    sidebarNameMetrics.sortCurrent !== 'name'
  ) {
    throw new Error(`Sidebar name-mode / home-session visibility check failed: ${JSON.stringify(sidebarNameMetrics)}`);
  }

  // Open Persona sort popover, capture it, then switch to 'activity' and verify order changes (scout updated 1m ago rises to top)
  await page.locator('[data-persona-sort-trigger]').click();
  await page.waitForSelector('[data-persona-sort-menu]', { timeout: 5_000 });
  await settlePage(page, { parkPointer: false, waitMs: 200 });
  const sidebarSortMenuPath = join(OUT, 'd39-gui-sidebar-persona-sort-menu@2x.png');
  await page.screenshot({ path: sidebarSortMenuPath });
  report.files.push(sidebarSortMenuPath);

  await page.locator('[data-persona-sort-option="activity"]').click();
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const sidebarActivityOrder = await page.evaluate(() =>
    [...document.querySelectorAll('[data-sidebar-persona-row]')].map((el) =>
      el.getAttribute('data-sidebar-persona-row'),
    ),
  );
  report.checks.sidebarActivityOrder = sidebarActivityOrder;
  if (sidebarActivityOrder[0] !== 'scout') {
    throw new Error(`Expected scout (most recent activity) first in activity sort mode, got: ${JSON.stringify(sidebarActivityOrder)}`);
  }
  const sidebarActivityPath = join(OUT, 'd39-gui-sidebar-persona-activity@2x.png');
  await page.screenshot({ path: sidebarActivityPath });
  report.files.push(sidebarActivityPath);

  // Switch back to 'name' and verify Alt+ArrowUp reorders and persists fixed custom order
  await page.locator('[data-persona-sort-trigger]').click();
  await page.locator('[data-persona-sort-option="name"]').click();
  await settlePage(page, { parkPointer: false, waitMs: 250 });
  const secondIdBefore = await page.evaluate(() =>
    document.querySelectorAll('[data-sidebar-persona-row]')[1]?.getAttribute('data-sidebar-persona-row') ?? null,
  );
  if (secondIdBefore) {
    await page.locator(`[data-sidebar-persona-row="${secondIdBefore}"]`).dispatchEvent('keydown', {
      key: 'ArrowUp',
      altKey: true,
      bubbles: true,
      cancelable: true,
    });
    await settlePage(page, { parkPointer: false, waitMs: 250 });
  }
  const orderAfterKeyMove = await page.evaluate(() => ({
    firstRow: document.querySelectorAll('[data-sidebar-persona-row]')[0]?.getAttribute('data-sidebar-persona-row') ?? null,
    stored: JSON.parse(localStorage.getItem('kiki.sidebar.personaOrder') ?? '[]'),
  }));
  report.checks.sidebarCustomOrder = orderAfterKeyMove;
  if (orderAfterKeyMove.firstRow !== secondIdBefore || orderAfterKeyMove.stored[0] !== secondIdBefore) {
    throw new Error(`Custom fixed reorder failed: ${JSON.stringify(orderAfterKeyMove)}`);
  }

  // Open 妮娅 switcher ▾ and verify all 13 conversations (daily + 12 topics) render scrollable without 8-row cut
  const niaSwitcherBtn = page.locator('[data-persona-switcher-toggle="nia"]');
  await niaSwitcherBtn.click();
  await page.waitForSelector('[data-persona-conversation-switcher]', { timeout: 10_000 });
  await settlePage(page, { parkPointer: false, waitMs: 350 });
  const switcherMetrics = await page.evaluate(() => {
    const panel = document.querySelector('[data-persona-conversation-switcher]');
    const items = panel ? [...panel.querySelectorAll('[data-conversation-item]')] : [];
    const scrollBox = panel?.querySelector('.overflow-y-auto');
    return {
      itemCount: items.length,
      hasSearchInput: panel?.querySelector('input[type="text"]') !== null,
      scrollable: scrollBox ? scrollBox.scrollHeight > scrollBox.clientHeight : false,
    };
  });
  report.checks.personaSwitcher = switcherMetrics;
  if (switcherMetrics.itemCount < 13 || !switcherMetrics.hasSearchInput || !switcherMetrics.scrollable) {
    throw new Error(`PersonaConversationSwitcher check failed: ${JSON.stringify(switcherMetrics)}`);
  }
  const switcherPath = join(OUT, 'd39-gui-sidebar-nia-switcher@2x.png');
  await page.screenshot({ path: switcherPath });
  report.files.push(switcherPath);
  await page.keyboard.press('Escape');
  await settlePage(page, { parkPointer: false, waitMs: 150 });

  // Scroll timeline to bottom for Turn 2 unified SendMessage verification
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const procTurn2Path = join(OUT, 'd39-gui-process-sendmessage-unified@2x.png');
  await page.screenshot({ path: procTurn2Path });
  report.files.push(procTurn2Path);

  // Settings -> General (`#st-card-timeline`) default & line mode verification
  const settingsUrl = `${webOrigin}/settings?server=${encodeURIComponent(fixtureOrigin)}&token=${FIXTURE_TOKEN}`;
  await page.goto(settingsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-timeline', { timeout: 20_000 });
  await page.locator('#st-card-timeline').scrollIntoViewIfNeeded();
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const settingsDefaultPath = join(OUT, 'd39-gui-settings-timeline-default@2x.png');
  await page.screenshot({ path: settingsDefaultPath });
  report.files.push(settingsDefaultPath);

  await page.locator('[data-timeline-cross-thread-choice="line"]').click();
  await settlePage(page, { parkPointer: false, waitMs: 250 });
  await page.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-transcript-scroll]', { timeout: 20_000 });
  await page.locator('[data-timeline-view-option="process"]').first().click();
  await page.waitForSelector('[data-history-fold]', { timeout: 15_000 });
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = 0;
  });
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const procLineMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    return {
      peerDialogCount: scroll.querySelectorAll('[data-peer-dialog]').length,
      peerInboundLine: scroll.querySelector('[data-inbound-comm="thread"]') !== null,
      humanBubbles: scroll.querySelectorAll('.bg-bubble-user').length,
    };
  });
  report.checks.processCrossThreadLine = procLineMetrics;
  if (procLineMetrics.peerDialogCount !== 0 || !procLineMetrics.peerInboundLine || procLineMetrics.humanBubbles !== 2) {
    throw new Error(`Process View cross-thread line check failed: ${JSON.stringify(procLineMetrics)}`);
  }
  const procLinePath = join(OUT, 'd39-gui-process-cross-thread-line@2x.png');
  await page.screenshot({ path: procLinePath });
  report.files.push(procLinePath);

  await context.close();

  // 2. Mobile 390x844 @2x
  const mobileCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    locale: 'zh-CN',
  });
  await mobileCtx.addInitScript(() => {
    localStorage.setItem('kiki.locale', 'zh');
  });
  const mobilePage = await mobileCtx.newPage();
  await mobilePage.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
  await mobilePage.waitForSelector('[data-transcript-scroll]', { timeout: 20_000 });
  await mobilePage.waitForSelector('[data-message-handoff]', { timeout: 20_000 });
  await mobilePage.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = 0;
  });
  await mobilePage.waitForSelector('.katex', { timeout: 20_000 });
  await settlePage(mobilePage, { parkPointer: false, waitMs: 400 });
  const mobileCheck = await mobilePage.evaluate(() => {
    const peerDialogs = [...document.querySelectorAll('[data-peer-dialog]')];
    const toggles = [...document.querySelectorAll('[data-peer-dialog] [data-collapsible-toggle]')];
    const katexCount = document.querySelectorAll('.katex').length;
    const katexDisplayCount = document.querySelectorAll('.katex-display').length;
    const horizontalOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    return {
      peerDialogCount: peerDialogs.length,
      peerHasPeerBg: peerDialogs.every((el) => el.classList.contains('bg-bubble-peer')),
      peerHasLegacyHeader: document.querySelectorAll('[data-peer-dialog-header]').length,
      collapsibleToggles: toggles.length,
      katexCount,
      katexDisplayCount,
      horizontalOverflow,
    };
  });
  report.checks.mobileMessage = mobileCheck;
  if (
    mobileCheck.peerDialogCount !== 3 ||
    !mobileCheck.peerHasPeerBg ||
    mobileCheck.peerHasLegacyHeader !== 0 ||
    mobileCheck.collapsibleToggles < 2 ||
    mobileCheck.katexCount < 5 ||
    mobileCheck.katexDisplayCount < 2 ||
    mobileCheck.horizontalOverflow
  ) {
    throw new Error(`Mobile contract failed: ${JSON.stringify(mobileCheck)}`);
  }
  const mobilePeerMathPath = join(OUT, 'd39-gui-mobile-peer-dialog-math@2x.png');
  await mobilePage.screenshot({ path: mobilePeerMathPath });
  report.files.push(mobilePeerMathPath);
  await mobileCtx.close();

  await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`[d39-proof] OK — wrote ${report.files.length} @2x PNGs to ${OUT}`);
} finally {
  await browser.close();
  await new Promise((done) => distServer.close(done));
  await fixture.stop();
}
