import smoke from './visual-proof-headless-smoke.mjs';

export default {
  name: 'model-picker-r2', scenario: 'model-picker', vite: true,
  matrix: { themes: ['light', 'dark'], locales: ['en', 'zh'], viewports: ['wide', 'narrow'] },
  routes: [{ name: 'recent-selected', path: '/new', waitFor: ['[data-composer-toolbar]'], setup: async (context) => {
    await smoke.routes[0].setup(context);
    const { page, view } = context;
    const openPicker = async () => {
      const visibleTrigger = page.locator('[data-execution-trigger]:visible');
      if (!await visibleTrigger.count()) await page.locator('[data-compact-model-sheet-trigger]:visible').click();
      await visibleTrigger.click();
    };
    await openPicker();
    const panel = page.locator('[data-select-panel][data-execution-panel]');
    const defaultRow = () => panel.locator('[data-execution-model-default]');
    if (await defaultRow().getAttribute('aria-selected') !== 'true') throw new Error('Initial default selection missing');
    if (!(await defaultRow().innerText()).includes('XTD/model-0')) throw new Error('Default target hint missing');
    await page.keyboard.type('CheapRouter-example-long-common-prefix-Gemini/model-0');
    const target = '[data-execution-model="CheapRouter-example-long-common-prefix-Gemini/model-0"]';
    await panel.locator(target).click();
    await openPicker();
    if (await defaultRow().getAttribute('aria-selected') !== 'false') throw new Error('Concrete selection still checks default');
    if (await panel.locator(target).getAttribute('aria-selected') !== 'true') throw new Error('Recent row not selected');
    if (await panel.locator('[role="option"][aria-selected="true"]').count() !== 1) throw new Error('Multiple selected rows');
    const source = panel.locator('button[aria-label="CheapRouter-example-long-common-prefix-Gemini"][aria-pressed]');
    if (await source.count() !== 1) throw new Error('Provider source column missing');
    {
      await source.click();
      if (await panel.locator(target).getAttribute('aria-selected') !== 'true') throw new Error('Provider selection differs from recent');
      await panel.locator('button[aria-label="' + (view.locale === 'zh' ? '最近使用' : 'Recently used') + '"][aria-pressed]').click();
      const sourceBox = await source.boundingBox();
      const sourceColumnBox = await panel.locator('[data-select-sources]').boundingBox();
      const effortBox = await panel.locator('[data-model-effort-controls]').boundingBox();
      if (effortBox.x < sourceBox.x + sourceBox.width || effortBox.x < sourceColumnBox.x + sourceColumnBox.width) throw new Error('Effort spans the supplier column');
      if (effortBox.width > 460 || (await panel.boundingBox()).width > 460) throw new Error('Effort block or panel too wide');
      await source.click();
      const list = panel.getByRole('listbox');
      const scrolled = await list.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
        return node.scrollHeight > node.clientHeight && node.scrollTop > 0;
      });
      if (!scrolled) throw new Error('Long model list does not scroll inside the panel');
      await panel.locator('[data-model-effort-controls] [role="radio"]').first().click({ trial: true });
      await panel.locator('[data-model-configure]').click({ trial: true });
      const panelBox = await panel.boundingBox();
      for (const control of ['[data-model-effort-controls]', '[data-model-configure]']) {
        const box = await panel.locator(control).boundingBox();
        if (box === null || box.y < panelBox.y || box.y + box.height > panelBox.y + panelBox.height + 1) {
          throw new Error(`${control} clipped by panel after scrolling`);
        }
      }
      await panel.locator('button[aria-label="' + (view.locale === 'zh' ? '最近使用' : 'Recently used') + '"][aria-pressed]').click();
    }
    await defaultRow().click();
    await openPicker();
    if (await defaultRow().getAttribute('aria-selected') !== 'true') throw new Error('Reset did not select default');
    await panel.locator(target).click();
    await openPicker();
    await panel.locator('[data-model-effort-controls]').waitFor();
    await panel.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
    const search = await panel.locator('input').boundingBox();
    const viewport = page.viewportSize();
    if (search === null || search.y < 48 || search.x < 0 || search.x + search.width > viewport.width) throw new Error('Search clipped by viewport or header');
  } }],
};
