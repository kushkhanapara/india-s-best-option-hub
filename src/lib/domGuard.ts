/**
 * Keep React working when a browser extension rewrites the page.
 *
 * Extensions that turn stock tickers into links (the Upstox browser extension does this for symbols such as
 * "RELIANCE"), and page translators, wrap or move text nodes that React owns. When React later removes or
 * re-inserts such a node it calls removeChild / insertBefore on the node's original parent, the browser throws
 * NotFoundError ("The node to be removed is not a child of this node"), and the whole page falls into the
 * error boundary.
 *
 * This guard makes those two calls tolerate a moved node: removing a node that has moved removes it from where
 * it now is, and inserting before a reference node that has moved appends instead. The approach is the one
 * suggested on React's own tracker for this problem (facebook/react#11538). It only changes behaviour in the
 * case that would otherwise throw, and logs it once so the cause is visible in the error report.
 */
import { log } from "@/lib/log";

let installed = false;
let reported = false;

function report(what: string) {
  if (reported) return;
  reported = true;
  log.warn(`A browser extension changed the page (${what}); React recovered. Disable page-rewriting extensions on this site if the layout looks wrong.`);
}

export function installDomGuard(proto: typeof Node.prototype = typeof Node !== "undefined" ? Node.prototype : (undefined as never)): void {
  if (installed || !proto) return;
  installed = true;
  const removeChild = proto.removeChild;
  const insertBefore = proto.insertBefore;

  proto.removeChild = function guardedRemoveChild<T extends Node>(this: Node, child: T): T {
    if (child.parentNode !== this) {
      report("removeChild");
      if (child.parentNode) return removeChild.call(child.parentNode, child) as T;
      return child;
    }
    return removeChild.call(this, child) as T;
  };

  proto.insertBefore = function guardedInsertBefore<T extends Node>(this: Node, node: T, ref: Node | null): T {
    if (ref && ref.parentNode !== this) {
      report("insertBefore");
      return insertBefore.call(this, node, null) as T;
    }
    return insertBefore.call(this, node, ref) as T;
  };
}

/** Test hook: allow installing again on a fresh prototype. */
export function resetDomGuardForTests(): void {
  installed = false;
  reported = false;
}
