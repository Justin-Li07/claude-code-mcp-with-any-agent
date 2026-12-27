// Where the chat stays while things inside it change size. jsdom has no layout, so the test sets the sizes.
import { act, fireEvent, render, screen } from '@testing-library/react';
import { msg } from '../test/fakes';
import { MessageList } from './MessageList';

const size = { content: 1000, view: 400, top: 100, scroll: 0 };
let settle: () => void;

beforeEach(() => {
  Object.assign(size, { content: 1000, view: 400, top: 100, scroll: 0 });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(cb: () => void) {
        settle = cb;
      }
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => size.content });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => size.view });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get: () => size.scroll,
    set: (v: number) => void (size.scroll = Math.max(0, Math.min(v, size.content - size.view))),
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ top: size.top }) as DOMRect);
});
afterEach(() => {
  for (const k of ['scrollHeight', 'clientHeight', 'scrollTop']) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[k];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount() {
  const none = () => {};
  const { container } = render(
    <MessageList messages={[msg({ id: 'm1', text: 'hi' })]} pending={[]} agents={{}} hasMore={false} loadingOlder={false} onLoadOlder={none} onRetry={none} onDiscard={none} empty={null} />,
  );
  const el = container.querySelector('.msg-scroll')!;
  act(() => settle());
  return el;
}
const resize = (p: Partial<typeof size>) => {
  Object.assign(size, p);
  act(() => settle());
};
const jump = () => screen.queryByRole('button', { name: /Latest/ });

it('stays at the newest message while steps grow and fold', () => {
  mount();
  expect(size.scroll).toBe(600);
  resize({ content: 1090 });
  expect(size.scroll).toBe(690);
  resize({ content: 1020 });
  expect(size.scroll).toBe(620);
});

it('a scroll event that comes after more has arrived does not count as scrolling up', () => {
  const el = mount();
  size.content = 1300; // grew, and the event from the last move is only now delivered
  fireEvent.scroll(el);
  expect(jump()).toBeNull();
  act(() => settle());
  expect(size.scroll).toBe(900);
});

it('leaves the owner alone while they read older messages, also when the header changes height', () => {
  const el = mount();
  size.scroll = 200;
  fireEvent.scroll(el);
  expect(jump()).not.toBeNull();
  resize({ content: 1300 });
  expect(size.scroll).toBe(200);
  // The list begins 30 lower, so it scrolls 30 on: the line being read stays where it was.
  resize({ top: 130, view: 370 });
  expect(size.scroll).toBe(230);
  size.scroll = 930;
  fireEvent.scroll(el);
  resize({ content: 1400 });
  expect(size.scroll).toBe(1030);
});

it('something the owner opens stays where it is, and folding it returns to the end', () => {
  const el = mount();
  const button = document.createElement('button');
  button.setAttribute('aria-expanded', 'false');
  el.append(button);
  fireEvent.click(button);
  resize({ content: 1340 });
  expect(size.scroll).toBe(600);
  expect(jump()).not.toBeNull();
  fireEvent.click(button);
  resize({ content: 1000 });
  expect(jump()).toBeNull();
  resize({ content: 1100 });
  expect(size.scroll).toBe(700);
});
