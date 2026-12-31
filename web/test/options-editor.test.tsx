// @vitest-environment jsdom
/**
 * Options editor (§5.1) component tests — THE COMBOBOX INDEX
 * ROUND-TRIP: descriptors → labeled controls → submit payload, where a
 * combobox selection lands as the item INDEX (number), never the
 * label. Also covers a11y basics: accessible labels + focus order.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  collectOptionValues,
  optionLabel,
  OptionsEditor,
  seedOptionDrafts,
} from '../src/components/OptionsEditor';
import { moduleFixture } from './fixtures';
import { autoCleanup } from './helpers';
import type { ModuleOptionDescriptorT } from '../src/api/hooks';

autoCleanup();

const DESCRIPTORS: ModuleOptionDescriptorT[] = [
  { name: 'Auto-skip pages', caption: '', kind: 'checkbox', defaultValue: false },
  { name: 'Custom UA', caption: '', kind: 'edit', defaultValue: '' },
  { name: 'Delay', caption: '', kind: 'spinedit', defaultValue: 0 },
  { name: 'Quality', caption: '', kind: 'combobox', defaultValue: 1, items: ['low', 'medium', 'high'] },
];

const MODULE = moduleFixture({ options: DESCRIPTORS });

describe('seedOptionDrafts', (): void => {
  it('seeds drafts from defaultValue (combobox keeps the index)', (): void => {
    const drafts = seedOptionDrafts(DESCRIPTORS);
    expect(drafts).toEqual({
      'Auto-skip pages': false,
      'Custom UA': '',
      Delay: '0',
      Quality: '1',
    });
  });

  it('seeds from the server-stored optionValues when present (persisted options, NEW-2)', (): void => {
    const drafts = seedOptionDrafts(DESCRIPTORS, { 'Auto-skip pages': true, Quality: 2 });
    expect(drafts).toEqual({
      'Auto-skip pages': true,
      'Custom UA': '',
      Delay: '0',
      Quality: '2',
    });
  });
});

describe('collectOptionValues — index round-trip', (): void => {
  it('round-trips defaults through seed → collect unchanged', (): void => {
    const values = collectOptionValues(DESCRIPTORS, seedOptionDrafts(DESCRIPTORS));
    expect(values).toEqual({
      'Auto-skip pages': false,
      'Custom UA': '',
      Delay: 0,
      Quality: 1, // INDEX, not the label 'medium'
    });
  });

  it('converts a combobox draft label index string to an integer index', (): void => {
    const values = collectOptionValues(DESCRIPTORS, {
      Quality: '2',
    });
    expect(values).toEqual({ Quality: 2 });
  });

  it('drops an out-of-range combobox index instead of guessing', (): void => {
    expect(collectOptionValues(DESCRIPTORS, { Quality: '9' })).toEqual({});
    expect(collectOptionValues(DESCRIPTORS, { Quality: 'nope' })).toEqual({});
    expect(collectOptionValues(DESCRIPTORS, { Quality: '-1' })).toEqual({});
  });

  it('coerces checkbox / edit / spinedit kinds to their wire types', (): void => {
    const values = collectOptionValues(DESCRIPTORS, {
      'Auto-skip pages': true,
      'Custom UA': 'Mozilla/5.0 fixture',
      Delay: '250',
    });
    expect(values).toEqual({
      'Auto-skip pages': true,
      'Custom UA': 'Mozilla/5.0 fixture',
      Delay: 250,
    });
  });
});

describe('OptionsEditor UI', (): void => {
  it('renders defaults: combobox shows the label at the default index', (): void => {
    render(<OptionsEditor module={MODULE} onSave={(): void => {}} />);
    const quality = screen.getByLabelText(/Quality/) as HTMLSelectElement;
    expect(quality.value).toBe('1');
    expect(screen.getByRole('option', { name: 'medium' })).toHaveProperty('selected', true);
    expect(screen.getByLabelText(/Auto-skip pages/)).not.toBeChecked();
    expect(screen.getByLabelText(/^Custom UA/)).toHaveValue('');
    expect(screen.getByLabelText(/^Delay/)).toHaveValue(0);
  });

  it('round-trips edits through the UI into the submit payload (index semantics)', async (): Promise<void> => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<OptionsEditor module={MODULE} onSave={onSave} />);

    await user.click(screen.getByLabelText(/Auto-skip pages/));
    await user.type(screen.getByLabelText(/^Custom UA/), 'UA-fix');
    await user.clear(screen.getByLabelText(/^Delay/));
    await user.type(screen.getByLabelText(/^Delay/), '5');
    await user.selectOptions(screen.getByLabelText(/Quality/), 'high');
    await user.click(screen.getByRole('button', { name: 'Save options' }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      'Auto-skip pages': true,
      'Custom UA': 'UA-fix',
      Delay: 5,
      Quality: 2, // the item INDEX of 'high' — §5.1 stores indexes
    });
    expect(screen.getByText('Options saved.')).toBeInTheDocument();
  });

  it('a11y basics: every control is labeled and tab order follows the DOM', async (): Promise<void> => {
    const user = userEvent.setup();
    render(<OptionsEditor module={MODULE} onSave={(): void => {}} />);

    // Labeled controls (label ↔ input association)
    expect(screen.getByLabelText(/Auto-skip pages/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Custom UA/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Delay/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Quality/)).toBeInTheDocument();

    // Focus order: checkbox → text → number → select → submit
    await user.tab();
    expect(screen.getByLabelText(/Auto-skip pages/)).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText(/^Custom UA/)).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText(/^Delay/)).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText(/Quality/)).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Save options' })).toHaveFocus();
  });
});

/**
 * FMD2 labels each option with the module's own caption
 * (AddOption*(name, caption, …), LuaWebsiteModules.pas:757-766) and
 * falls back to the trimmed name only when the caption is blank
 * (frmWebsiteOptionCustom.pas:255, :262-263). Before story 52 the
 * editor showed the raw key (`svrpref`).
 */
describe('option labels — the module caption (FMD2 parity)', (): void => {
  // MangaKatana.lua:35 + its `en` lang table (:20-23)
  const KATANA = moduleFixture({
    name: 'MangaKatana',
    options: [
      {
        name: 'svrpref',
        caption: 'Server preference:',
        kind: 'combobox',
        defaultValue: 0,
        items: ['Server 1', 'Server 2', 'Server 3'],
      },
      { name: 'showgroup', caption: 'Show scanlation group', kind: 'checkbox', defaultValue: false },
      { name: 'session', caption: '  Session ID:  ', kind: 'edit', defaultValue: '' },
      { name: 'mdx_delay', caption: '   ', kind: 'spinedit', defaultValue: 1 },
    ],
  });

  it('optionLabel: trimmed caption, else the trimmed key', (): void => {
    expect(optionLabel({ name: 'svrpref', caption: 'Server preference:' })).toBe('Server preference:');
    expect(optionLabel({ name: 'session', caption: '  Session ID:  ' })).toBe('Session ID:');
    expect(optionLabel({ name: ' mdx_delay ', caption: '   ' })).toBe('mdx_delay');
    expect(optionLabel({ name: 'lang', caption: '' })).toBe('lang');
  });

  it('every control is labeled by the caption, not the raw key', (): void => {
    render(<OptionsEditor module={KATANA} onSave={(): void => {}} />);
    expect(screen.getByLabelText(/^Server preference:/)).toHaveValue('0');
    expect(screen.getByLabelText('Show scanlation group')).not.toBeChecked();
    expect(screen.getByLabelText('Session ID:')).toHaveValue('');
    // blank caption → the key, like FMD2
    expect(screen.getByLabelText('mdx_delay')).toHaveValue(1);
    expect(screen.queryByText(/svrpref/)).toBeNull();
    expect(screen.queryByText(/showgroup/)).toBeNull();
  });
});

// 1.0 battery DSK-05 (jargon part): the form spoke storage internals —
// "(combobox values store the item index)", "(stored: item index)".
describe('OptionsEditor copy', (): void => {
  it('labels the options without storage jargon', (): void => {
    render(<OptionsEditor module={MODULE} onSave={(): void => {}} />);
    expect(screen.getByRole('group', { name: 'Site options' })).toBeInTheDocument();
    expect(screen.getByLabelText('Quality')).toBeInTheDocument();
    expect(document.body.textContent ?? '').not.toMatch(/item index/);
  });
});
