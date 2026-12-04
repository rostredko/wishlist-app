import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushEventQueue, getAnalyticsPage, trackEvent, trackPageView } from '@utils/analytics';
import { BLOG_SLUG_PAIRS } from '@constants/blogArticles';

describe('landing-page analytics configuration', () => {
  const shell = readFileSync('index.html', 'utf8');
  const bootstrap = [...shell.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .find(([, script]) => script.includes("gtag('config'"))?.[1] ?? '';

  function runBootstrap(path: string, referrer = '') {
    const location = new URL(path, 'https://wishlistapp.com.ua');
    const browser = { location, dataLayer: [] as ArrayLike<unknown>[] };
    runInNewContext(bootstrap, { window: browser, document: { referrer }, URL, URLSearchParams });
    const config = browser.dataLayer.map(args => Array.from(args)).find(args => args[0] === 'config');
    expect(config).toBeDefined();
    return config?.[2];
  }

  it('preserves ChatGPT attribution when the landing link has a tag but no referrer', () => {
    const config = runBootstrap('/en/wishlist/private-list?utm_source=chatgpt.com&utm_medium=private-medium&email=private@example.test');
    expect(config).toMatchObject({
      send_page_view: false,
      page_location: 'https://wishlistapp.com.ua/en',
      page_referrer: '',
      campaign_source: 'chatgpt.com',
      campaign_medium: 'ai-assistant',
    });
    expect(JSON.stringify(config)).not.toMatch(/private-list|private-medium|private@example|\?utm_/);
  });

  it.each([
    ['/?utm_source=chatgpt.com', 'https://chatgpt.com/private-conversation', 'https://chatgpt.com'],
    ['/ua?utm_source=chatgpt.com', 'https://www.google.com/search?q=private', 'https://www.google.com'],
    ['/ua?utm_source=chatgpt.com.example.test&utm_medium=ai-assistant', '', ''],
    ['/ua?utm_source=private@example.test', '', ''],
    ['/ua', '', ''],
  ])('leaves existing attribution in place for %s with referrer %s', (path, referrer, origin) => {
    const config = runBootstrap(path, referrer);
    expect(config).toMatchObject({ page_location: 'https://wishlistapp.com.ua/ua', page_referrer: origin });
    expect(config).not.toHaveProperty('campaign_source');
    expect(config).not.toHaveProperty('campaign_medium');
  });
});

beforeEach(async () => {
  window.gtag = vi.fn();
  window.dataLayer = [];
  await flushEventQueue();
  vi.mocked(window.gtag).mockClear();
  window.history.replaceState({}, '', '/en/wishlist/private-access-token?email=private@example.com');
  document.title = 'Private person birthday';
});

describe('bounded product analytics', () => {
  it('classifies every Ukrainian and English article as an article', () => {
    for (const pair of BLOG_SLUG_PAIRS) {
      for (const language of ['ua', 'en'] as const) {
        const path = `/${language}/blog/${pair[language]}`;
        expect(getAnalyticsPage(path)).toMatchObject({ page_path: path, page_type: 'article', language });
      }
    }
  });

  it('keeps the same previous-page referrer for events within a visit', async () => {
    await trackPageView('/en');
    await trackPageView('/en/wishlist/private-access-token');
    await trackEvent('wishlist_view', { viewer_role: 'guest' });
    const calls = vi.mocked(window.gtag!).mock.calls;
    expect(calls.at(-1)?.[2]).toMatchObject({ page_referrer: `${window.location.origin}/en` });
  });
  it('removes personal text, identifiers and raw URLs while retaining bounded dimensions', async () => {
    await trackEvent('wishlist_item_add', {
      event_label: 'Private person', item_name: 'Private gift', wishlist_id: 'private-access-token',
      user_id: 'user-private', url: 'https://shop.test/?email=private@example.com',
      has_link: true, is_demo: false, viewer_role: 'owner', currency: 'UAH',
    });
    const payload = vi.mocked(window.gtag!).mock.calls.at(-1);
    expect(payload).toEqual(['event', 'wishlist_item_add', expect.objectContaining({
      has_link: true, is_demo: false, viewer_role: 'owner', currency: 'UAH',
      page_location: `${window.location.origin}/en/wishlist/personal`, page_title: 'Wishlist - WishList App',
    })]);
    expect(JSON.stringify(payload)).not.toMatch(/Private|private-access-token|private@example|user-private|shop.test/);
  });

  it('uses stable route metadata and removes queries and personal IDs from pageviews', async () => {
    await trackPageView('/en/wishlist/private-access-token?name=Private');
    expect(window.gtag).toHaveBeenLastCalledWith('event', 'page_view', expect.objectContaining({
      page_path: '/en/wishlist/personal', page_title: 'Wishlist - WishList App',
    }));
    expect(JSON.stringify(vi.mocked(window.gtag!).mock.calls)).not.toMatch(/Private|private-access-token/);
  });

  it('does not trust arbitrary strings passed as bounded dimensions', async () => {
    await trackEvent('wishlist_create', { viewer_role: 'Private person', creation_method: 'email@example.com', value: 100 });
    expect(window.gtag).toHaveBeenLastCalledWith('event', 'wishlist_create', expect.not.objectContaining({
      viewer_role: 'Private person', creation_method: 'email@example.com', value: 100,
    }));
  });

  it('keeps the seasonal guide and title suggestion keys but never free text', async () => {
    await trackEvent('holiday_guide_click', { guide: 'st_nicholas' });
    expect(window.gtag).toHaveBeenLastCalledWith('event', 'holiday_guide_click', expect.objectContaining({ guide: 'st_nicholas' }));
    await trackEvent('title_suggestion_click', { suggestion: 'secret_santa' });
    expect(window.gtag).toHaveBeenLastCalledWith('event', 'title_suggestion_click', expect.objectContaining({ suggestion: 'secret_santa' }));
    await trackEvent('title_suggestion_click', { suggestion: 'Таємний Санта 2026', guide: '/ua/blog/x' });
    expect(JSON.stringify(vi.mocked(window.gtag!).mock.calls.at(-1))).not.toMatch(/Таємний|\/ua\/blog\/x|"suggestion"|"guide"/);
  });

  it('keeps the banner operation as a bounded failure dimension', async () => {
    await trackEvent('wishlist_operation_failed', { operation: 'banner', error_category: 'persistence' });
    expect(window.gtag).toHaveBeenLastCalledWith('event', 'wishlist_operation_failed', expect.objectContaining({
      operation: 'banner', error_category: 'persistence',
    }));
  });

  it('keeps actions safe if analytics throws and flushes a queued event once', async () => {
    window.gtag = vi.fn(() => { throw new Error('blocked'); });
    await expect(trackEvent('wishlist_share_copy', { method: 'clipboard' })).resolves.toBeUndefined();
    window.gtag = vi.fn();
    await flushEventQueue();
    await flushEventQueue();
    expect(vi.mocked(window.gtag).mock.calls.filter(call => call[1] === 'wishlist_share_copy')).toHaveLength(1);
  });
});
