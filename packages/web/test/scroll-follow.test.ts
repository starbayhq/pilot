import { describe, expect, it } from 'vitest';
import { createScrollFollower } from '../src/lib/scroll-follow';

const scroller = (scrollTop: number, scrollHeight = 1000) => ({ scrollTop, scrollHeight, clientHeight: 500 });

describe('scroll following', () => {
  it('follows within the configured slack when scrolling down', () => {
    const follow = createScrollFollower(72);
    expect(follow(scroller(400))).toBe(false);
    expect(follow(scroller(428))).toBe(false);
    expect(follow(scroller(429))).toBe(true);
  });

  it('pauses on upward movement, resumes within the slack when scrolling down, and stays as it is when still', () => {
    const follow = createScrollFollower(20);
    expect(follow(scroller(500))).toBe(true);
    expect(follow(scroller(500, 1100))).toBe(true);
    expect(follow(scroller(490))).toBe(false);
    expect(follow(scroller(489))).toBe(false);
    expect(follow(scroller(490))).toBe(true);
    expect(follow(scroller(487))).toBe(false);
    expect(follow(scroller(487))).toBe(false);
    expect(follow(scroller(480))).toBe(false);
    expect(follow(scroller(480))).toBe(false);
  });

  it('keeps following when the browser clamps to the new end after content shrinks', () => {
    const follow = createScrollFollower(20);
    expect(follow(scroller(500))).toBe(true);
    expect(follow(scroller(400, 902))).toBe(false);
    expect(follow(scroller(399.5, 901))).toBe(true);
    expect(follow(scroller(300, 800))).toBe(true);
  });

  it('keeps following when a late font shifts the text, but not when a reader scrolls slowly', () => {
    const follow = createScrollFollower(20);
    expect(follow(scroller(500))).toBe(true);
    expect(follow(scroller(499, 1010))).toBe(true);
    expect(follow(scroller(498, 1010))).toBe(true);
    expect(follow(scroller(497))).toBe(false);
    // Jumping to an older message can leave scrollTop at zero even as the history grows.
    expect(follow(scroller(0, 500))).toBe(true);
    expect(follow(scroller(0, 1300), true)).toBe(false);
  });

  it('keeps separate history for each scroller', () => {
    const first = createScrollFollower(20);
    const second = createScrollFollower(20);
    expect(first(scroller(500))).toBe(true);
    expect(second(scroller(490))).toBe(true);
    expect(first(scroller(490))).toBe(false);
    expect(second(scroller(490))).toBe(true);
  });
});
