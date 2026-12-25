import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErrorBoundary, isStaleChunk } from './ErrorBoundary';

/* isStaleChunk --------------------------------------------------------------------------------- */

describe('isStaleChunk', () => {
  it.each([
    ['Chromium', new TypeError('Failed to fetch dynamically imported module: https://club.example/assets/ReaderPage-3f2a9c.js')],
    ['WebKit', new TypeError('Importing a module script failed.')],
    ['Firefox', new TypeError('error loading dynamically imported module: https://club.example/assets/ReaderPage-3f2a9c.js')],
    ['Vite (a stylesheet of the missing chunk)', new Error('Unable to preload CSS for /assets/ReaderPage-3f2a9c.css')],
    ['a chunk loader that names its errors', Object.assign(new Error('Loading chunk 7 failed.'), { name: 'ChunkLoadError' })],
    ['the message thrown as a plain string', 'Importing a module script failed.'],
  ])('recognises a part of the app that is gone after an update (%s)', (_engine, error) => {
    expect(isStaleChunk(error)).toBe(true);
  });

  it.each([
    ['a failed API request', new TypeError('Failed to fetch')],
    ['a WebKit network error', new TypeError('Load failed')],
    ['a bug in a component', new TypeError("Cannot read properties of undefined (reading 'map')")],
    ['a syntax error', new SyntaxError('Unexpected token < in JSON at position 0')],
    ['an API error', Object.assign(new Error('Request failed (500).'), { name: 'ApiError' })],
    ['nothing', undefined],
    ['null', null],
    ['an object', { message: 'boom' }],
  ])('does not mistake other errors for one (%s)', (_label, error) => {
    expect(isStaleChunk(error)).toBe(false);
  });
});

/* ErrorBoundary -------------------------------------------------------------------------------- */

function Boom({ error }: { error: Error }): never {
  throw error;
}

describe('ErrorBoundary', () => {
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // React and the boundary both report caught errors to the console; keep the output readable.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    reload = vi.fn();
    vi.stubGlobal('location', { pathname: '/books/book_alice/read', reload });
    sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows a calm error page instead of a blank app when a screen fails to render', () => {
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={new TypeError("Cannot read properties of undefined (reading 'map')")} />
      </ErrorBoundary>,
    );
    const alert = screen.getByRole('alert');
    expect(alert.dataset.testid).toBe('error-page');
    expect(screen.getByRole('heading', { name: 'Something went wrong on this page' })).toBeTruthy();
    expect(alert.textContent).toContain('Your reading and notes are safe.');
    expect(screen.getByRole('link', { name: 'Your clubs' }).getAttribute('href')).toBe('/');
    // An ordinary bug does not reload the page by itself.
    expect(reload).not.toHaveBeenCalled();
  });

  it('reloads when the reader asks', () => {
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={new Error('broken')} />
      </ErrorBoundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('recovers when the route (resetKey) changes', () => {
    const { rerender } = render(
      <ErrorBoundary resetKey="/books/1">
        <Boom error={new Error('broken')} />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    rerender(
      <ErrorBoundary resetKey="/books/2">
        <p>Another page</p>
      </ErrorBoundary>,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Another page')).toBeTruthy();
  });

  it('stays on the error page while the route is the same', () => {
    const { rerender } = render(
      <ErrorBoundary resetKey="/books/1">
        <Boom error={new Error('broken')} />
      </ErrorBoundary>,
    );
    rerender(
      <ErrorBoundary resetKey="/books/1">
        <p>Same page</p>
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Same page')).toBeNull();
  });

  it('catches the error again if the new route fails too', () => {
    const { rerender } = render(
      <ErrorBoundary resetKey="/books/1">
        <Boom error={new Error('broken')} />
      </ErrorBoundary>,
    );
    rerender(
      <ErrorBoundary resetKey="/books/2">
        <Boom error={new Error('also broken')} />
      </ErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('reloads once to fetch the new version when a screen’s code is gone after an update', () => {
    const stale = new TypeError('Failed to fetch dynamically imported module: https://club.example/assets/ReaderPage-3f2a9c.js');
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toBeTruthy();
    cleanup();

    // Still broken after the reload (say the server really lacks it): no reload loop.
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toBeTruthy();
    cleanup();

    // Another page whose code is gone gets its own reload.
    vi.stubGlobal('location', { pathname: '/clubs/club_1', reload });
    render(
      <ErrorBoundary resetKey="/b">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it('reloads again for a later deploy in the same tab, without risking a reload loop', () => {
    let now = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const stale = new TypeError('Failed to fetch dynamically imported module: https://club.example/assets/ReaderPage-3f2a9c.js');

    // First deploy: automatic reload.
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
    cleanup();

    // Still missing 10 seconds later (the reload itself failed): stay on the error page.
    now += 10_000;
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toBeTruthy();
    cleanup();

    // A later deploy replaces the chunk again in the same tab on the same path: reload again.
    now += 60_000;
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(2);
    cleanup();

    // Still missing right after that second reload: stop again, no loop.
    now += 5_000;
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it.each([
    ['a previous plain pathname', '/books/book_alice/read'],
    ['corrupted JSON', '{not json'],
  ])('reloads once and replaces %s left in sessionStorage', (_what, stored) => {
    sessionStorage.setItem('bookclub:reloaded-for-chunk', stored);
    const stale = new TypeError('Importing a module script failed.');

    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
    cleanup();

    // The marker was replaced with a valid timestamped record, so an immediate repeat does not loop.
    render(
      <ErrorBoundary resetKey="/a">
        <Boom error={stale} />
      </ErrorBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['full', 'setItem' as const, 'QuotaExceededError'],
    ['blocked', 'getItem' as const, 'SecurityError'],
  ])('leaves reloading to the reader when storage is %s so it cannot loop', (_what, method, name) => {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => {
      throw new DOMException('No storage.', name);
    });
    const stale = new TypeError('Failed to fetch dynamically imported module: https://club.example/assets/ReaderPage-3f2a9c.js');
    for (let load = 0; load < 3; load++) {
      cleanup();
      render(
        <ErrorBoundary resetKey="/a">
          <Boom error={stale} />
        </ErrorBoundary>,
      );
    }
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
