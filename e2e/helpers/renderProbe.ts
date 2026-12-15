import type { Page } from "@playwright/test";

/**
 * Counts the components React actually renders, through the same commit hook
 * React DevTools uses. It works on production builds and needs no app changes.
 * Install before navigating.
 */
export async function installRenderProbe(page: Page): Promise<void> {
  await page.addInitScript(() => {
    interface Fiber {
      tag: number;
      flags: number;
      child: Fiber | null;
      sibling: Fiber | null;
      alternate: Fiber | null;
    }
    const PERFORMED_WORK = 1;
    // Function, class, forwardRef, memo and simple memo components.
    const COMPONENT_TAGS = new Set([0, 1, 11, 14, 15]);
    const probe = { commits: 0, rendered: 0 };

    function count(next: Fiber, previous: Fiber | null): number {
      let total = COMPONENT_TAGS.has(next.tag) && next.flags & PERFORMED_WORK ? 1 : 0;
      // An untouched subtree keeps its child pointer, and its flags are stale.
      if (previous && next.child === previous.child) return total;
      for (let child = next.child; child; child = child.sibling) total += count(child, child.alternate);
      return total;
    }

    Object.assign(window, {
      __renderProbe: probe,
      __REACT_DEVTOOLS_GLOBAL_HOOK__: {
        supportsFiber: true,
        renderers: new Map(),
        inject: () => 1,
        checkDCE() {},
        onCommitFiberUnmount() {},
        onPostCommitFiberRoot() {},
        onCommitFiberRoot(_id: number, root: { current: Fiber }) {
          probe.commits += 1;
          probe.rendered += count(root.current, root.current.alternate);
        },
      },
    });
  });
}

/** Components rendered while `action` ran, including work it left for the next frames. */
export async function countRenders(page: Page, action: () => Promise<void> | void): Promise<{ commits: number; rendered: number }> {
  const read = () =>
    page.evaluate(async () => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const { commits, rendered } = (window as unknown as { __renderProbe: { commits: number; rendered: number } }).__renderProbe;
      return { commits, rendered };
    });
  const before = await read();
  await action();
  await page.waitForTimeout(300);
  const after = await read();
  return { commits: after.commits - before.commits, rendered: after.rendered - before.rendered };
}
