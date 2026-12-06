// Keyboard inset: pinch-zoom shrinks the visual viewport too, so the gap only
// counts as a keyboard while the user is typing in a text field.
import { describe, expect, it } from 'vitest';
import { isTextEntry, keyboardInset } from '../src/client/App.tsx';

describe('isTextEntry', () => {
  it('accepts textareas and contenteditables', () => {
    expect(isTextEntry({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTextEntry({ tagName: 'div', isContentEditable: true })).toBe(true);
  });

  it('accepts text-entry inputs', () => {
    expect(isTextEntry({ tagName: 'INPUT', type: 'text' })).toBe(true);
    expect(isTextEntry({ tagName: 'input' })).toBe(true);
    expect(isTextEntry({ tagName: 'INPUT', type: 'password' })).toBe(true);
    expect(isTextEntry({ tagName: 'INPUT', type: 'search' })).toBe(true);
  });

  it('rejects controls that never raise the keyboard', () => {
    expect(isTextEntry(null)).toBe(false);
    expect(isTextEntry(undefined)).toBe(false);
    expect(isTextEntry({ tagName: 'DIV' })).toBe(false);
    expect(isTextEntry({ tagName: 'BUTTON' })).toBe(false);
    expect(isTextEntry({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTextEntry({ tagName: 'INPUT', type: 'radio' })).toBe(false);
    expect(isTextEntry({ tagName: 'INPUT', type: 'button' })).toBe(false);
    expect(isTextEntry({ tagName: 'INPUT', type: 'range' })).toBe(false);
  });
});

describe('keyboardInset', () => {
  it('returns the viewport gap while typing', () => {
    expect(keyboardInset(800, 500, { tagName: 'TEXTAREA' })).toBe(300);
  });

  it('returns 0 when nothing editable has focus (e.g. pinch-zoom)', () => {
    expect(keyboardInset(800, 500, null)).toBe(0);
    expect(keyboardInset(800, 500, { tagName: 'DIV' })).toBe(0);
    expect(keyboardInset(800, 500, { tagName: 'INPUT', type: 'checkbox' })).toBe(0);
  });

  it('never goes negative', () => {
    expect(keyboardInset(500, 800, { tagName: 'TEXTAREA' })).toBe(0);
  });
});
