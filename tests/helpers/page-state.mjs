// Printed when a browser test fails: a bare waitForFunction timeout does not
// say whether the page was still working or had already reported an error.
export async function reportPageState(context) {
  for (const page of context?.pages() || []) {
    if (!page.url().startsWith('chrome-extension:')) continue;
    const state = await Promise.race([
      page.evaluate(async () => {
        const text = selector => [...document.querySelectorAll(selector)].filter(node => !node.hidden).map(node => node.textContent.trim()).filter(Boolean);
        const ledger = (await chrome.storage.session.get('imagecrate.imageResources.v1'))['imagecrate.imageResources.v1'];
        return {
          ledger: Object.values(ledger || {}),
          limit: globalThis.__qaLimit,
          visibility: document.visibilityState,
          message: text('#message'), errors: text('#error, #save-error'),
          cards: [...document.querySelectorAll('#grid .card')].slice(0, 10).map(card => ({
            url: card.dataset.url?.slice(-60), dimensions: card.querySelector('[data-dimensions]')?.textContent,
            preview: card.querySelector('.preview-error')?.textContent || (card.querySelector('.thumb img') ? 'shown' : 'none'),
          })),
        };
      }).catch(error => ({ unreadable: error.message })),
      new Promise(resolve => setTimeout(() => resolve({ unreadable: 'no response in 5s' }), 5000)),
    ]);
    console.error('PAGE STATE', JSON.stringify(state));
  }
}
