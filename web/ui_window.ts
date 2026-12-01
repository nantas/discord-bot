type Page<T> = { items: T[]; nextCursor: string | null };

// The console serves a single nonce-authorized script. Keep this factory self-contained
// so that the inline script and tests can use the same implementation.
export function createPageWindow<T>(overscan = 8) {
  type LoadedPage = Page<T> & { first: number; cursor: string | null };
  let pages: LoadedPage[] = [];
  let end = 0;
  let nextCursor: string | null = null;
  let started = false;
  const lifetime = new AbortController();
  const heights = new Map<number, number>();
  let offsets: { index: number; delta: number }[] | undefined;

  function measure(index: number, height: number, estimate: number) {
    if (!(height > 0) || (heights.get(index) ?? 0) === height - estimate) return false;
    if (height === estimate) heights.delete(index);
    else heights.set(index, height - estimate);
    offsets = undefined;
    return true;
  }

  function offset(index: number, estimate: number) {
    if (!offsets) {
      let delta = 0;
      offsets = [...heights].sort(([left], [right]) => left - right).map(([row, change]) => ({ index: row, delta: delta += change }));
    }
    let low = 0;
    let high = offsets.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (offsets[middle].index < index) low = middle + 1;
      else high = middle;
    }
    return index * estimate + (offsets[low - 1]?.delta ?? 0);
  }

  function indexAt(position: number, estimate: number) {
    let low = 0;
    let high = end;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (offset(middle, estimate) <= position) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  function range(scrollTop: number, height: number, rowHeight: number) {
    const firstVisible = indexAt(scrollTop, rowHeight);
    const bottom = scrollTop + height;
    const last = indexAt(bottom, rowHeight);
    const pastVisible = Math.min(end, last + Number(offset(last, rowHeight) < bottom));
    return {
      first: Math.min(end, Math.max(0, firstVisible - overscan)),
      past: Math.min(end, pastVisible + overscan),
      firstVisible,
      pastVisible,
    };
  }

  function append(page: Page<T>, cursor: string | null) {
    if (lifetime.signal.aborted) return;
    started = true;
    nextCursor = page.nextCursor;
    // An empty but resumable server page can occur when scanning sparse transcripts.
    // Advance its cursor without retaining another payload or using a visual slot.
    if (!page.items.length) return;
    pages.push({ items: page.items, nextCursor: page.nextCursor, cursor, first: end });
    end += page.items.length;
  }

  function trim(first: number, pageSize: number) {
    // Retain one page of backward scroll beyond overscan. Earlier history starts
    // again at the head because the API exposes only forward keyset cursors.
    while (pages.length > 1 && pages[0].first + pages[0].items.length <= first - pageSize) pages.shift();
  }

  function items(first: number, past: number) {
    return pages.flatMap((page) => {
      const from = Math.max(0, first - page.first);
      const through = Math.min(page.items.length, past - page.first);
      return through > from ? page.items.slice(from, through) : [];
    });
  }

  function refreshAnchor(visible: number) {
    return pages.find((page) => visible < page.first + page.items.length);
  }

  function replaceFrom(first: number) {
    pages = pages.filter((page) => page.first < first);
    end = first;
    for (const index of heights.keys()) if (index >= first) heights.delete(index);
    offsets = undefined;
  }

  function clear() {
    pages = [];
    heights.clear();
    offsets = undefined;
    end = 0;
    nextCursor = null;
    started = false;
  }

  return {
    signal: lifetime.signal, range, measure, offset, indexAt, append, trim, items, refreshAnchor, replaceFrom, clear,
    get end() { return end; },
    get first() { return pages[0]?.first ?? end; },
    get loaded() { return end - (pages[0]?.first ?? end); },
    get nextCursor() { return nextCursor; },
    get hasNext() { return !started || nextCursor !== null; },
    dispose() { lifetime.abort(); clear(); },
  };
}
