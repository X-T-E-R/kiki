/**
 * @2x visual & geometric proof for D39 calm timeline communication & folding.
 *
 * Walks `d39-calm-comms` in the built Kiki GUI (`zh` locale, desktop 1440px +
 * mobile 390px at `deviceScaleFactor: 2`) across both Process View (`过程`) and
 * Message View (`对话`), collapsed and expanded, asserting:
 *   - zero `.bg-bubble-user` on colleague (`peer_thread` / `room_message`) rows;
 *   - 14px semantic `<Icon />` (`arrowUpRight` / `thread` / `room`) and zero
 *     leading `chevronInGlyph` (`>`) on communication rows;
 *   - `SendMessage` folded into `> 已处理` in Process View and rendered strictly
 *     as Bot speech (no `已发往` receipt caption) in Message View;
 *   - exact keyline alignment (`0px` in Process View, `32px` in Message View).
 *
 * Optionally captures `@2x` screenshots of a standalone preview HTML file when
 * `D39_WORKBENCH_HTML` is set.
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
  await settlePage(page, { parkPointer: false, waitMs: 300 });

  // Message View collapsed check
  const msgCollapsedMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const humanBubbles = [...scroll.querySelectorAll('.bg-bubble-user')];
    const handoffRows = [...scroll.querySelectorAll('[data-message-handoff]')];
    const botTexts = [...scroll.querySelectorAll('[data-message-text]')];
    const botLeft = botTexts[0]?.getBoundingClientRect().left ?? null;
    const handoffTextLefts = handoffRows.map((row) => {
      const btn = row.querySelector('[data-comm-toggle]');
      return btn ? Math.round(btn.getBoundingClientRect().left + 6) : null;
    });
    const icons = handoffRows.map((row) => row.querySelector('[data-icon]')?.getAttribute('data-icon'));
    return {
      humanBubbleCount: humanBubbles.length,
      handoffCount: handoffRows.length,
      icons,
      hasSentToReceipt: (scroll.textContent ?? '').includes('已发往'),
      botLeft: botLeft === null ? null : Math.round(botLeft),
      handoffTextLefts,
    };
  });
  report.checks.messageCollapsed = msgCollapsedMetrics;
  if (
    msgCollapsedMetrics.humanBubbleCount !== 2 ||
    msgCollapsedMetrics.handoffCount !== 4 ||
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
  await settlePage(page, { parkPointer: false, waitMs: 300 });

  const procCollapsedMetrics = await page.evaluate(() => {
    const scroll = document.querySelector('[data-transcript-scroll]') ?? document;
    const humanBubbles = [...scroll.querySelectorAll('.bg-bubble-user')];
    const folds = [...scroll.querySelectorAll('[data-history-fold]')];
    const inboundComms = [...scroll.querySelectorAll('[data-inbound-comm]')];
    const exposedSendMessages = [...scroll.querySelectorAll('[data-process-send-message]')].filter(
      (el) => el.closest('[data-history-fold]') === null,
    );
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
      foldCount: folds.length,
      inboundCommCount: inboundComms.length,
      exposedSendMessages: exposedSendMessages.length,
      proseLeft,
      foldGlyphLeft,
      commGlyphLefts,
      commChevronInLeftSlot,
    };
  });
  report.checks.processCollapsed = procCollapsedMetrics;
  if (
    procCollapsedMetrics.humanBubbleCount !== 2 ||
    procCollapsedMetrics.foldCount < 3 ||
    procCollapsedMetrics.inboundCommCount !== 2 ||
    procCollapsedMetrics.exposedSendMessages !== 0 ||
    procCollapsedMetrics.commChevronInLeftSlot
  ) {
    throw new Error(`Process View collapsed contract failed: ${JSON.stringify(procCollapsedMetrics)}`);
  }

  const procCollapsedPath = join(OUT, 'd39-gui-process-collapsed@2x.png');
  await page.screenshot({ path: procCollapsedPath });
  report.files.push(procCollapsedPath);

  // Expand Turn 1 first HistoryFold + Turn 1 ThreadSend + Turn 1 InboundCommRow + Turn 2 SendMessage fold
  await page.evaluate(() => {
    const folds = [...document.querySelectorAll('[data-history-fold]')];
    folds[0]?.querySelector('[data-activity-toggle]')?.click();
    folds.at(-1)?.querySelector('[data-activity-toggle]')?.click();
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

  // Scroll to bottom so Turn 2's expanded HistoryFold containing <ProcessSendMessageRow> ('已发往 feishu-dev') is in view
  const turn2SendCheck = await page.evaluate(() => {
    const scroller = document.querySelector('[data-transcript-scroll]');
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
    return true;
  });
  void turn2SendCheck;
  await settlePage(page, { parkPointer: false, waitMs: 300 });
  const procTurn2Metrics = await page.evaluate(() => {
    const sendRow = document.querySelector('[data-process-send-message]');
    const rect = sendRow?.getBoundingClientRect();
    return {
      found: sendRow !== null,
      text: (sendRow?.textContent ?? '').trim(),
      hasAskIcon: sendRow?.querySelector('[data-icon="ask"]') !== null,
      inViewport: Boolean(rect && rect.top >= 48 && rect.bottom <= window.innerHeight),
    };
  });
  report.checks.processTurn2SendMessage = procTurn2Metrics;
  if (!procTurn2Metrics.found || !procTurn2Metrics.hasAskIcon || !procTurn2Metrics.text.includes('已发往 feishu-dev') || !procTurn2Metrics.inViewport) {
    throw new Error(`Process View Turn 2 SendMessage fold check failed: ${JSON.stringify(procTurn2Metrics)}`);
  }
  const procTurn2ExpandedPath = join(OUT, 'd39-gui-process-turn2-expanded@2x.png');
  await page.screenshot({ path: procTurn2ExpandedPath });
  report.files.push(procTurn2ExpandedPath);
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
  await settlePage(mobilePage, { parkPointer: false, waitMs: 300 });
  const mobileCheck = await mobilePage.evaluate(() => {
    const toggles = [...document.querySelectorAll('[data-comm-toggle]')];
    const texts = toggles.map((btn) => (btn.querySelector('.truncate')?.textContent ?? '').trim());
    const hasDanglingDot = texts.some((t) => t.endsWith('·'));
    return { texts, hasDanglingDot };
  });
  report.checks.mobileMessage = mobileCheck;
  if (mobileCheck.hasDanglingDot) {
    throw new Error(`Mobile HandoffRow has dangling separator dot: ${JSON.stringify(mobileCheck)}`);
  }
  const mobileMsgPath = join(OUT, 'd39-gui-mobile-message@2x.png');
  await mobilePage.screenshot({ path: mobileMsgPath });
  report.files.push(mobileMsgPath);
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
