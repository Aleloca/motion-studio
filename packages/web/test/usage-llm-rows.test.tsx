import { workspaceSettingsSchema, type UsageReport } from '@motion-studio/shared';
import { render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../src/i18n.tsx';

const days = ['2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09'];
const report = (llm: { calls: number; costUsd: number }): UsageReport => ({
  from: '2026-10-02T22:00:00.000Z', to: '2026-10-09T22:00:00.000Z',
  total: { tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, costUsd: null },
  byDay: days.map((day) => ({ day, tokens: 0, costUsd: null })), byProject: [], byKind: [],
  paid: {
    costUsd: 0.4 + llm.costUsd, calls: 2 + llm.calls,
    byDay: days.map((day) => ({ day, costUsd: 0, calls: 0 })),
    byService: [
      { provider: 'openai', costUsd: 0.4, calls: 2, units: [{ unit: 'tokens', amount: 100 }] },
      { provider: 'higgsfield', costUsd: 0, calls: 0, units: [] },
      { provider: 'gemini', ...llm, units: [] },
      { provider: 'anthropic', costUsd: 0, calls: 0, units: [] },
    ],
    byKind: [
      { service: 'images', costUsd: 0.4, calls: 2, units: [{ unit: 'tokens', amount: 100 }] },
      { service: 'llm', ...llm, units: [] },
    ],
    byProject: [],
  },
  trackedSince: '2026-09-01T09:00:00.000Z', billing: 'subscription', utcOffsetMinutes: 120,
});
let current: UsageReport;
const api = { getSecrets: vi.fn(async () => []), getUsage: vi.fn(async () => structuredClone(current)), setLanguage: vi.fn(), updateSettings: vi.fn() };
vi.mock('../src/api.ts', () => ({ api, ApiError: class extends Error {} }));
const { AppSettings } = await import('../src/screens/AppSettings.tsx');

const open = async (r: UsageReport) => {
  current = r;
  render(
    <I18nProvider locale="en">
      <AppSettings section="usage" settings={workspaceSettingsSchema.parse({ schemaVersion: 1 })} checks={[]} checking={false} checksRun={1} loadError={null} onRecheck={() => {}}
        language="system" systemLocale="en" onLanguage={() => {}} onSettings={() => {}} />
    </I18nProvider>,
  );
  return screen.findByRole('region', { name: 'Paid services · last 7 days' });
};
afterEach(() => vi.clearAllMocks());

describe('the paid usage card and the service API text rows', () => {
  it('hides Gemini, Anthropic and the text kind while they have no call and no cost', async () => {
    const card = await open(report({ calls: 0, costUsd: 0 }));
    expect(within(card).getByText('OpenAI')).toBeTruthy();
    expect(within(card).queryByText('Gemini')).toBeNull();
    expect(within(card).queryByText('Anthropic')).toBeNull();
    expect(within(card).queryByText('Text (API)')).toBeNull();
  });
  it('shows Gemini and the text kind once they have been used', async () => {
    const card = await open(report({ calls: 3, costUsd: 0.05 }));
    expect(within(card).getByText('Gemini')).toBeTruthy();
    expect(within(card).getByText('Text (API)')).toBeTruthy();
    expect(within(card).queryByText('Anthropic')).toBeNull();
  });
});
