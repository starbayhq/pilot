type Scroller = { scrollTop: number; scrollHeight: number; clientHeight: number };

/** Returns a function that reports whether to follow new output, treating upward motion as a pause so updates cannot pull the reader back. */
export function createScrollFollower(slack: number) {
  let previousTop = NaN;
  let following = false;
  return ({ scrollTop, scrollHeight, clientHeight }: Scroller, jumped = false) => {
    const up = previousTop - scrollTop;
    // Each font that loads late can shift the text by a pixel. The steps of a slow reader add up.
    if (!jumped && following && up >= 0 && up <= 2) return true;
    previousTop = scrollTop;
    // A shrinking scroll area can clamp scrollTop to its new end.
    following = scrollHeight - clientHeight - scrollTop < (up >= 0 ? 2 : slack);
    return following;
  };
}
