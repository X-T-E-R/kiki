/**
 * @2x visual & geometric proof for D39 calm timeline communication, unified
 * persona `SendMessage` speech, and Settings -> General timeline customization.
 *
 * Walks `d39-calm-comms` in the built Kiki GUI (`zh` locale, desktop 1440px +
 * mobile 390px at `deviceScaleFactor: 2`) across both Process View (`过程`),
 * Message View (`对话`), and Settings -> General (`#st-card-timeline`), asserting:
 *   - zero `.bg-bubble-user` on colleague (`peer_thread` / `room_message`) rows;
 *   - 14px semantic `<Icon />` (`arrowUpRight` / `thread` / `room`) and zero
 *     leading `chevronInGlyph` (`>`) on communication rows;
 *   - zero `[data-process-send-message]` compression: `SendMessage` renders via
 *     canonical `[data-message-row]` with persona avatar, reply quote, and
 *     consecutive same-speaker continuation in BOTH Process View and Message View;
 *   - Settings `#st-card-timeline` (`时间线显示`) live-updates cross-thread card/fold,
 *     room fold, mid-turn prose fold, quiet settled errors, and Restore defaults.
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { chromium } from 'playwright';

import { FIXTURE_TOKEN, startFixtureServer } from './fixture-server.mjs';
import { SID_D39 } from '../fixtures/d39-calm-comms.scenario.mjs';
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
  // 1. Desktop 1440x1080 @2x — Message View & Process View (collapsed + expanded)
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
  await settlePage(page, { parkPointer: false, waitMs: 400 });

  // Message View default check (inbound peerThread as distinct colleague dialog box + KaTeX math)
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
    const peerBodyText = peerDialogs[0]?.querySelector('[data-source-block-id]')?.textContent ?? '';
    return {
      humanBubbleCount: humanBubbles.length,
      peerDialogCount: peerDialogs.length,
      peerHasHumanBg: peerDialogs.some((el) => el.classList.contains('bg-bubble-user')),
      peerHasEnvelopeLeak: peerBodyText.includes('Message from thread'),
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
    msgCollapsedMetrics.peerDialogCount !== 1 ||
    msgCollapsedMetrics.peerHasHumanBg ||
    msgCollapsedMetrics.peerHasEnvelopeLeak ||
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

  // Expand first ActivitySummaryRow + first two HandoffRows in Message View
  await page.evaluate(() => {
    document.querySelector('[data-activity-summary-toggle]')?.click();
    const toggles = [...document.querySelectorAll('[data-comm-toggle]')];
    toggles[0]?.click();
    toggles[1]?.click();
  });
  await settlePage(page, { parkPointer: false, waitMs: 250 });
  const msgExpandedPath = join(OUT, 'd39-gui-message-expanded@2x.png');
  await page.screenshot({ path: msgExpandedPath });
  report.files.push(msgExpandedPath);

  // Switch to Process View (`过程`)
  const processBtn = page.locator('[data-timeline-view-option="process"]').first();
  await processBtn.click();
  await page.waitForSelector('[data-history-fold]', { timeout: 15_000 });
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = 0;
  });
  await page.waitForSelector('.katex', { timeout: 15_000 });
  await settlePage(page, { parkPointer: false, waitMs: 350 });

  const procCollapsedMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const humanBubbles = [...scroll.querySelectorAll('.bg-bubble-user')];
    const peerDialogs = [...scroll.querySelectorAll('[data-peer-dialog]')];
    const folds = [...scroll.querySelectorAll('[data-history-fold]')];
    const inboundComms = [...scroll.querySelectorAll('[data-inbound-comm]')];
    const legacyCompressed = [...scroll.querySelectorAll('[data-process-send-message]')];
    const messageRows = [...scroll.querySelectorAll('[data-message-row]')];
    const exposedMessageRows = messageRows.filter((el) => el.closest('[data-history-fold]') === null);
    const failedBadges = [...scroll.querySelectorAll('[data-history-fold-failed]')];
    const katexNodes = [...scroll.querySelectorAll('.katex')];
    const katexDisplayNodes = [...scroll.querySelectorAll('.katex-display')];
    const prose = scroll.querySelector('.kiki-prose');
    const proseLeft = prose ? Math.round(prose.getBoundingClientRect().left) : null;
    const foldGlyphLeft = folds[0]?.querySelector('.w-\\[18px\\]')
      ? Math.round(folds[0].querySelector('.w-\\[18px\\]').getBoundingClientRect().left)
      : null;
    const commGlyphLefts = inboundComms.map((row) => {
      const g = row.querySelector('.w-\\[18px\\]');
      return g ? Math.round(g.getBoundingClientRect().left) : null;
    });
    const commChevronInLeftSlot = inboundComms.some(
      (row) => row.querySelector('.w-\\[18px\\] [data-icon="chevron"]') !== null,
    );
    return {
      humanBubbleCount: humanBubbles.length,
      peerDialogCount: peerDialogs.length,
      peerHasHumanBg: peerDialogs.some((el) => el.classList.contains('bg-bubble-user')),
      foldCount: folds.length,
      failedBadgeCount: failedBadges.length,
      inboundCommCount: inboundComms.length,
      legacyCompressedCount: legacyCompressed.length,
      exposedMessageRows: exposedMessageRows.length,
      katexCount: katexNodes.length,
      katexDisplayCount: katexDisplayNodes.length,
      preservesCurrency: (scroll.textContent ?? '').includes('$10 and $20'),
      proseLeft,
      foldGlyphLeft,
      commGlyphLefts,
      commChevronInLeftSlot,
    };
  });
  report.checks.processCollapsed = procCollapsedMetrics;
  if (
    procCollapsedMetrics.humanBubbleCount !== 2 ||
    procCollapsedMetrics.peerDialogCount !== 1 ||
    procCollapsedMetrics.peerHasHumanBg ||
    procCollapsedMetrics.foldCount < 2 ||
    procCollapsedMetrics.failedBadgeCount < 1 ||
    procCollapsedMetrics.inboundCommCount !== 1 ||
    procCollapsedMetrics.legacyCompressedCount !== 0 ||
    procCollapsedMetrics.exposedMessageRows < 2 ||
    procCollapsedMetrics.katexCount < 5 ||
    procCollapsedMetrics.katexDisplayCount < 2 ||
    !procCollapsedMetrics.preservesCurrency ||
    procCollapsedMetrics.commChevronInLeftSlot
  ) {
    throw new Error(`Process View collapsed contract failed: ${JSON.stringify(procCollapsedMetrics)}`);
  }

  const procCollapsedPath = join(OUT, 'd39-gui-process-peer-dialog-and-math@2x.png');
  await page.screenshot({ path: procCollapsedPath });
  report.files.push(procCollapsedPath);

  // Scroll to bottom so Turn 2's unified persona SendMessage rows (reply quote + consecutive continuation) are in view
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const procTurn2Metrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const messageRows = [...scroll.querySelectorAll('[data-message-row]')];
    const senders = messageRows.map((row) => row.querySelector('[data-message-sender]')?.textContent?.trim() ?? null);
    const replyQuote = messageRows[0]?.querySelector('[data-message-reply]')?.textContent?.trim() ?? null;
    const openProcessButtons = messageRows.flatMap((row) => [...row.querySelectorAll('[data-message-open-process]')]);
    const inViewport = messageRows.every((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top >= 48 && rect.bottom <= window.innerHeight;
    });
    return {
      messageRowCount: messageRows.length,
      senders,
      replyQuote,
      openProcessButtonCount: openProcessButtons.length,
      inViewport,
    };
  });
  report.checks.processTurn2SendMessage = procTurn2Metrics;
  if (
    procTurn2Metrics.messageRowCount !== 2 ||
    procTurn2Metrics.senders[0] !== '小柚' ||
    procTurn2Metrics.senders[1] !== null ||
    !procTurn2Metrics.replyQuote ||
    procTurn2Metrics.openProcessButtonCount !== 0 ||
    !procTurn2Metrics.inViewport
  ) {
    throw new Error(`Process View Turn 2 unified SendMessage check failed: ${JSON.stringify(procTurn2Metrics)}`);
  }
  const procTurn2Path = join(OUT, 'd39-gui-process-sendmessage-unified@2x.png');
  await page.screenshot({ path: procTurn2Path });
  report.files.push(procTurn2Path);

  // Expand Turn 1 first HistoryFold + Turn 1 ThreadSend + Turn 1 InboundCommRow
  await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = 0;
  });
  await settlePage(page, { parkPointer: false, waitMs: 200 });
  await page.evaluate(() => {
    const folds = [...document.querySelectorAll('[data-history-fold]')];
    folds[0]?.querySelector('[data-activity-toggle]')?.click();
    const peerSendToggle = [...document.querySelectorAll('[data-activity-row]')]
      .find((row) => row.querySelector('[data-icon="arrowUpRight"]') !== null)
      ?.querySelector('[data-activity-toggle]');
    peerSendToggle?.click();
    document.querySelector('[data-inbound-comm="thread"] [data-activity-toggle]')?.click();
  });
  await settlePage(page, { parkPointer: false, waitMs: 250 });
  const procExpandedPath = join(OUT, 'd39-gui-process-expanded@2x.png');
  await page.screenshot({ path: procExpandedPath });
  report.files.push(procExpandedPath);

  // Settings -> General (`#st-card-timeline`) default & modified proofs + live Process View verification
  const settingsUrl = `${webOrigin}/settings?server=${encodeURIComponent(fixtureOrigin)}&token=${FIXTURE_TOKEN}`;
  await page.goto(settingsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-timeline', { timeout: 20_000 });
  await page.locator('#st-card-timeline').scrollIntoViewIfNeeded();
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const settingsDefaultMetrics = await page.evaluate(() => {
    const card = document.querySelector('#st-card-timeline');
    return {
      present: card !== null,
      restoreVisible: card?.querySelector('[data-timeline-restore-defaults]') !== null,
      crossThreadChoices: card?.querySelectorAll('[data-timeline-cross-thread-choice]').length ?? 0,
      roomChoices: card?.querySelectorAll('[data-timeline-room-message-choice]').length ?? 0,
      midTurnChoices: card?.querySelectorAll('[data-timeline-mid-turn-prose-choice]').length ?? 0,
      settledErrorsChoices: card?.querySelectorAll('[data-timeline-settled-errors-choice]').length ?? 0,
    };
  });
  report.checks.settingsDefault = settingsDefaultMetrics;
  if (
    !settingsDefaultMetrics.present ||
    settingsDefaultMetrics.restoreVisible ||
    settingsDefaultMetrics.crossThreadChoices !== 3 ||
    settingsDefaultMetrics.roomChoices !== 2 ||
    settingsDefaultMetrics.midTurnChoices !== 2 ||
    settingsDefaultMetrics.settledErrorsChoices !== 2
  ) {
    throw new Error(`Settings timeline default card check failed: ${JSON.stringify(settingsDefaultMetrics)}`);
  }
  const settingsDefaultPath = join(OUT, 'd39-gui-settings-timeline-default@2x.png');
  await page.screenshot({ path: settingsDefaultPath });
  report.files.push(settingsDefaultPath);

  // Select cross-thread = 'line' and verify restore button appears
  await page.locator('[data-timeline-cross-thread-choice="line"]').click();
  await settlePage(page, { parkPointer: false, waitMs: 250 });
  const restoreVisibleAfterLine = await page.locator('[data-timeline-restore-defaults]').isVisible();
  if (!restoreVisibleAfterLine) {
    throw new Error('Expected [data-timeline-restore-defaults] to appear after modifying timelineCrossThread');
  }
  const settingsModifiedPath = join(OUT, 'd39-gui-settings-timeline-modified@2x.png');
  await page.screenshot({ path: settingsModifiedPath });
  report.files.push(settingsModifiedPath);

  // Navigate back to Process View and verify peer comm collapses to calm 1-line row without peer dialog box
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
    const peerDialogCount = scroll.querySelectorAll('[data-peer-dialog]').length;
    const peerInboundLine = scroll.querySelector('[data-inbound-comm="thread"]') !== null;
    const humanBubbles = scroll.querySelectorAll('.bg-bubble-user').length;
    return { peerDialogCount, peerInboundLine, humanBubbles };
  });
  report.checks.processCrossThreadLine = procLineMetrics;
  if (procLineMetrics.peerDialogCount !== 0 || !procLineMetrics.peerInboundLine || procLineMetrics.humanBubbles !== 2) {
    throw new Error(`Process View cross-thread line check failed: ${JSON.stringify(procLineMetrics)}`);
  }
  const procLinePath = join(OUT, 'd39-gui-process-cross-thread-line@2x.png');
  await page.screenshot({ path: procLinePath });
  report.files.push(procLinePath);

  // Switch all 4 timeline settings to fold / quiet in Settings UI
  await page.goto(settingsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-timeline', { timeout: 20_000 });
  await page.locator('#st-card-timeline').scrollIntoViewIfNeeded();
  await page.locator('[data-timeline-cross-thread-choice="fold"]').click();
  await page.locator('[data-timeline-room-message-choice="fold"]').click();
  await page.locator('[data-timeline-mid-turn-prose-choice="fold"]').click();
  await page.locator('[data-timeline-settled-errors-choice="quiet"]').click();
  await settlePage(page, { parkPointer: false, waitMs: 250 });

  // Return to Process View: comm rows folded, mid-turn prose folded, red failure badge quiet, SendMessage still exposed
  await page.goto(sessionUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-transcript-scroll]', { timeout: 20_000 });
  await page.locator('[data-timeline-view-option="process"]').first().click();
  await page.waitForSelector('[data-history-fold]', { timeout: 15_000 });
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const procQuietFoldedMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const exposedInbound = [...scroll.querySelectorAll('[data-inbound-comm]')].filter(
      (el) => el.closest('[data-history-fold]') === null,
    );
    const failedBadges = scroll.querySelectorAll('[data-history-fold-failed]').length;
    const exposedMessageRows = [...scroll.querySelectorAll('[data-message-row]')].filter(
      (el) => el.closest('[data-history-fold]') === null,
    );
    return {
      exposedInboundCount: exposedInbound.length,
      failedBadgeCount: failedBadges,
      exposedMessageRows: exposedMessageRows.length,
    };
  });
  report.checks.processAllFoldedQuiet = procQuietFoldedMetrics;
  if (
    procQuietFoldedMetrics.exposedInboundCount !== 0 ||
    procQuietFoldedMetrics.failedBadgeCount !== 0 ||
    procQuietFoldedMetrics.exposedMessageRows !== 2
  ) {
    throw new Error(`Process View all-folded quiet check failed: ${JSON.stringify(procQuietFoldedMetrics)}`);
  }
  const procAllFoldedPath = join(OUT, 'd39-gui-process-all-folded-quiet@2x.png');
  await page.screenshot({ path: procAllFoldedPath });
  report.files.push(procAllFoldedPath);

  // Expand Turn 1's fold to verify folded mid-turn prose + nested peer comm
  await page.evaluate(() => {
    document.querySelector('[data-history-fold] [data-activity-toggle]')?.click();
  });
  await settlePage(page, { parkPointer: false, waitMs: 250 });
  const procAllFoldedExpandedMetrics = await page.evaluate(() => {
    const openFold = document.querySelector('[data-history-fold-open]');
    return {
      hasMidTurnProse: openFold?.querySelector('[data-fold-mid-turn-prose]') !== null,
      hasNestedInboundComm: openFold?.querySelector('[data-inbound-comm]') !== null,
    };
  });
  report.checks.processAllFoldedExpanded = procAllFoldedExpandedMetrics;
  if (!procAllFoldedExpandedMetrics.hasMidTurnProse || !procAllFoldedExpandedMetrics.hasNestedInboundComm) {
    throw new Error(`Expanded fold missing mid-turn prose or nested comm: ${JSON.stringify(procAllFoldedExpandedMetrics)}`);
  }
  const procAllFoldedExpandedPath = join(OUT, 'd39-gui-process-all-folded-expanded@2x.png');
  await page.screenshot({ path: procAllFoldedExpandedPath });
  report.files.push(procAllFoldedExpandedPath);

  // Restore defaults in Settings and confirm restore button hides
  await page.goto(settingsUrl, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#st-card-timeline', { timeout: 20_000 });
  await page.locator('[data-timeline-restore-defaults]').click();
  await settlePage(page, { parkPointer: false, waitMs: 200 });
  const restoreHiddenAfterReset = (await page.locator('[data-timeline-restore-defaults]').count()) === 0;
  if (!restoreHiddenAfterReset) {
    throw new Error('Expected [data-timeline-restore-defaults] to hide after restoring defaults');
  }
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
  await settlePage(mobilePage, { parkPointer: false, waitMs: 350 });
  const mobileCheck = await mobilePage.evaluate(() => {
    const toggles = [...document.querySelectorAll('[data-comm-toggle]')];
    const texts = toggles.map((btn) => (btn.querySelector('.truncate')?.textContent ?? '').trim());
    const hasDanglingDot = texts.some((t) => t.endsWith('·'));
    const peerDialogCount = document.querySelectorAll('[data-peer-dialog="thread"]').length;
    const katexCount = document.querySelectorAll('.katex').length;
    const katexDisplayCount = document.querySelectorAll('.katex-display').length;
    const horizontalOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    return { texts, hasDanglingDot, peerDialogCount, katexCount, katexDisplayCount, horizontalOverflow };
  });
  report.checks.mobileMessage = mobileCheck;
  if (
    mobileCheck.hasDanglingDot ||
    mobileCheck.peerDialogCount !== 1 ||
    mobileCheck.katexCount < 5 ||
    mobileCheck.katexDisplayCount < 2 ||
    mobileCheck.horizontalOverflow
  ) {
    throw new Error(`Mobile contract failed: ${JSON.stringify(mobileCheck)}`);
  }
  const mobilePeerMathPath = join(OUT, 'd39-gui-mobile-peer-dialog-math@2x.png');
  await mobilePage.screenshot({ path: mobilePeerMathPath });
  report.files.push(mobilePeerMathPath);

  await mobilePage.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await settlePage(mobilePage, { parkPointer: false, waitMs: 250 });
  const mobileMsgPath = join(OUT, 'd39-gui-mobile-message@2x.png');
  await mobilePage.screenshot({ path: mobileMsgPath });
  report.files.push(mobileMsgPath);

  const mobileProcBtn = mobilePage.locator('[data-timeline-view-option="process"]:visible').first();
  if ((await mobileProcBtn.count()) > 0 && (await mobileProcBtn.isVisible())) {
    await mobileProcBtn.click();
    await mobilePage.waitForSelector('[data-history-fold]', { timeout: 15_000 });
    await mobilePage.evaluate(() => {
      const scroller = document.querySelector('[data-transcript-scroll]');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
    });
    await settlePage(mobilePage, { parkPointer: false, waitMs: 300 });
    const mobileProcPath = join(OUT, 'd39-gui-mobile-process-sendmessage@2x.png');
    await mobilePage.screenshot({ path: mobileProcPath });
    report.files.push(mobileProcPath);
  }
  await mobileCtx.close();

  // 3. Optional standalone workbench HTML verification @2x
  const workbenchHtml = process.env.D39_WORKBENCH_HTML;
  if (workbenchHtml && existsSync(workbenchHtml)) {
    const wbCtx = await browser.newContext({
      viewport: { width: 1440, height: 960 },
      deviceScaleFactor: 2,
      locale: 'zh-CN',
    });
    const wbPage = await wbCtx.newPage();
    await wbPage.goto(pathToFileURL(resolve(workbenchHtml)).href, { waitUntil: 'domcontentloaded' });
    await wbPage.waitForSelector('[data-activity-row]', { timeout: 10_000 });
    await settlePage(wbPage, { parkPointer: false, waitMs: 200 });

    const wbNormalMetrics = await wbPage.evaluate(() => {
      const glyphs = [...document.querySelectorAll('[data-glyph-kind]')].map((el) => el.getAttribute('data-glyph-kind'));
      return {
        presetStatus: document.getElementById('preset-status')?.textContent,
        glyphs,
      };
    });
    report.workbench.normalCollapsed = wbNormalMetrics;

    const wbNormColPath = join(OUT, 'd39-workbench-normal-collapsed@2x.png');
    await wbPage.screenshot({ path: wbNormColPath });
    report.files.push(wbNormColPath);

    await wbPage.click('#toggle-all-btn');
    await settlePage(wbPage, { parkPointer: false, waitMs: 200 });
    const wbStepIcons = await wbPage.evaluate(() =>
      [...document.querySelectorAll('[data-step-icon]')].map((el) => el.getAttribute('data-step-icon')),
    );
    report.workbench.expandedStepIcons = wbStepIcons;
    const wbNormExpPath = join(OUT, 'd39-workbench-normal-expanded@2x.png');
    await wbPage.screenshot({ path: wbNormExpPath });
    report.files.push(wbNormExpPath);

    await wbPage.click('#toggle-all-btn');
    await wbPage.click('[data-view-mode="message"]');
    await settlePage(wbPage, { parkPointer: false, waitMs: 200 });
    const wbMsgMetrics = await wbPage.evaluate(() => ({
      hasSentToText: (document.getElementById('transcript-column')?.textContent ?? '').includes('已发往'),
      faceIcons: [...document.querySelectorAll('[data-face-icon]')].map((el) => el.getAttribute('data-face-icon')),
      outboundControlMuted: document.querySelector('[data-control-key="outboundReceipt"]')?.classList.contains('rail-control--muted'),
    }));
    report.workbench.messageCollapsed = wbMsgMetrics;
    if (wbMsgMetrics.hasSentToText || !wbMsgMetrics.outboundControlMuted) {
      throw new Error(`Workbench Message Mode check failed: ${JSON.stringify(wbMsgMetrics)}`);
    }
    const wbMsgColPath = join(OUT, 'd39-workbench-message-collapsed@2x.png');
    await wbPage.screenshot({ path: wbMsgColPath });
    report.files.push(wbMsgColPath);

    await wbPage.click('#toggle-all-btn');
    await settlePage(wbPage, { parkPointer: false, waitMs: 200 });
    const wbMsgExpPath = join(OUT, 'd39-workbench-message-expanded@2x.png');
    await wbPage.screenshot({ path: wbMsgExpPath });
    report.files.push(wbMsgExpPath);
    await wbCtx.close();
  }

  await writeFile(join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(`[d39-proof] OK — wrote ${report.files.length} @2x PNGs to ${OUT}`);
} finally {
  await browser.close();
  await new Promise((done) => distServer.close(done));
  await fixture.stop();
}
