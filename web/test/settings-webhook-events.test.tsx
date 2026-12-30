// @vitest-environment jsdom
/**
 * Story 23 review round 2: Settings → Webhook renders one switch per
 * event class (incl. the new chapter.new / job.failed). Each switch shows
 * the STORED toggle and a save PUTs exactly that toggle flipped, the
 * others unchanged. The onboarding mount renders no switches and keeps
 * carrying the stored toggles.
 */
import { describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsPage } from '../src/pages/SettingsPage';
import { WebhookNotifyForm } from '../src/components/onboarding/WebhookNotifyForm';
import { autoCleanup, FULL_SETTINGS, mockFetch, renderWithProviders, type MockRoute } from './helpers';
import { moduleFixture } from './fixtures';

autoCleanup();

type Events = { chapterDownloaded: boolean; favoritesDigest: boolean; failureDigest: boolean; chapterNew: boolean; jobFailed: boolean; health: boolean };

const STORED_EVENTS: Events = {
  chapterDownloaded: true,
  favoritesDigest: false,
  failureDigest: true,
  chapterNew: true,
  jobFailed: false,
  health: false,
};

function routes(puts: { path: string; body: unknown }[]): MockRoute[] {
  const stored = { ...FULL_SETTINGS, webhook: { url: 'https://hooks.example/x', secretSet: false, secretState: 'unset', events: STORED_EVENTS } };
  return [
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/modules',
      respond: (): { body: object } => ({ body: { modules: [moduleFixture({ id: '1'.repeat(32), name: 'Alpha' })], count: 1 } }),
    },
    {
      method: 'GET',
      match: (url): boolean => url.pathname === '/api/settings',
      respond: (): { body: object } => ({ body: stored }),
    },
    {
      method: 'PUT',
      match: (url): boolean => url.pathname === '/api/settings/webhook',
      respond: (url, body): { body: object } => {
        puts.push({ path: url.pathname, body });
        return { body: stored };
      },
    },
  ];
}

const SWITCHES: ReadonlyArray<{ key: keyof Events; name: RegExp }> = [
  { key: 'chapterNew', name: /New chapters found by a check/ },
  { key: 'chapterDownloaded', name: /Each downloaded chapter/ },
  { key: 'favoritesDigest', name: /Summary after each check sweep/ },
  { key: 'failureDigest', name: /Check failures, grouped per site/ },
  { key: 'jobFailed', name: /Download failures, grouped per site/ },
  { key: 'health', name: /Scheduled checks stopped or recovered/ },
];

describe('Settings → Webhook event switches', (): void => {
  it('every switch renders the stored toggle (accessible name + switch role)', async (): Promise<void> => {
    renderWithProviders(<SettingsPage />, { fetch: mockFetch(routes([])).fetch });
    await screen.findByTestId('settings-webhook-events');
    for (const { key, name } of SWITCHES) {
      const control = await screen.findByRole('switch', { name });
      await waitFor((): void => {
        expect(control).toBeEnabled();
      });
      if (STORED_EVENTS[key]) {
        expect(control).toBeChecked();
      } else {
        expect(control).not.toBeChecked();
      }
    }
  });

  for (const { key, name } of SWITCHES) {
    it(`flipping "${key}" PUTs events.${key} flipped, the other toggles unchanged`, async (): Promise<void> => {
      const puts: { path: string; body: unknown }[] = [];
      renderWithProviders(<SettingsPage />, { fetch: mockFetch(routes(puts)).fetch });
      const control = await screen.findByRole('switch', { name });
      await waitFor((): void => {
        expect(control).toBeEnabled();
      });
      const save = screen.getByTestId('settings-webhook-save');
      expect(save).toBeDisabled();
      await userEvent.click(control);
      expect(save).toBeEnabled();
      await userEvent.click(save);
      await waitFor((): void => {
        expect(puts).toHaveLength(1);
      });
      expect(puts[0]).toEqual({
        path: '/api/settings/webhook',
        body: { url: 'https://hooks.example/x', events: { ...STORED_EVENTS, [key]: !STORED_EVENTS[key] } },
      });
    });
  }

  it('onboarding: no switches; a save carries the stored toggles unchanged', async (): Promise<void> => {
    const puts: { path: string; body: unknown }[] = [];
    renderWithProviders(<WebhookNotifyForm />, { fetch: mockFetch(routes(puts)).fetch });
    const url = await screen.findByTestId('onboarding-webhook-url');
    await waitFor((): void => {
      expect(url).toHaveValue('https://hooks.example/x');
    });
    expect(screen.queryByRole('switch')).toBeNull();
    await userEvent.clear(url);
    await userEvent.type(url, 'https://hooks.example/y');
    await userEvent.click(screen.getByTestId('onboarding-webhook-save'));
    await waitFor((): void => {
      expect(puts).toHaveLength(1);
    });
    expect(puts[0]?.body).toEqual({ url: 'https://hooks.example/y', events: STORED_EVENTS });
  });
});
