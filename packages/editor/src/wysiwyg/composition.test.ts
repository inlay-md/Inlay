// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
/**
 * The IME guard must know that it guards something (C15): it recognises Milkdown's
 * input-rule plugin from the outside, so an update that changes the plugin has to fail
 * here and in the editor, not switch the guard off in silence.
 */

import { customInputRules } from '@milkdown/kit/prose';
import { Plugin, PluginKey, type PluginSpec } from '@milkdown/kit/prose/state';
import { describe, expect, it } from 'vitest';
import { guardInputRules } from './composition.ts';

const events = (plugin: Plugin | undefined) => Object.keys(plugin?.props.handleDOMEvents ?? {});

/** An input-rule plugin as Milkdown builds it, under another name. */
function inputRulesNamed(name: string, flagged = true): Plugin {
  const spec: PluginSpec<unknown> & { isInputRules?: boolean } = {
    key: new PluginKey(name),
    props: { handleTextInput: () => true, handleDOMEvents: { compositionend: () => false } },
  };
  if (flagged) spec.isInputRules = true;
  return new Plugin(spec);
}

describe('IME guard', () => {
  it("wraps Milkdown's own plugin and leaves the others alone", () => {
    const original = customInputRules({ rules: [] });
    expect(events(original), 'what the guard is there for').toContain('compositionend');
    const other = new Plugin({ props: { handleDOMEvents: { compositionend: () => false } } });
    const guarded = guardInputRules([other, original]);
    expect(guarded[0]).toBe(other);
    expect(events(guarded[1])).toEqual([]);
  });

  it('finds the plugin under another name by the flag ProseMirror itself uses', () => {
    const [guarded] = guardInputRules([inputRulesNamed('RENAMED_UPSTREAM')]);
    expect(events(guarded)).toEqual([]);
  });

  it('lets typed text reach the rules, but not text that is being composed', () => {
    const [guarded] = guardInputRules([inputRulesNamed('RULES_THAT_ALWAYS_APPLY')]);
    const typed = (composing: boolean) =>
      guarded?.props.handleTextInput?.call(
        guarded,
        { composing } as never,
        0,
        0,
        'x',
        () => ({}) as never,
      );
    expect(typed(false)).toBe(true);
    expect(typed(true)).toBe(false);
  });

  it('refuses a plugin list in which it finds nothing to guard', () => {
    expect(() => guardInputRules([])).toThrow(/input-rule/);
    expect(() => guardInputRules([inputRulesNamed('RENAMED_UPSTREAM', false)])).toThrow(
      /input-rule/,
    );
  });
});
