// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { installDomGuard, resetDomGuardForTests } from "./domGuard";

/** What a ticker-linking extension does: wrap a text node React owns in its own <a>. */
function wrapTickerLikeAnExtension(container: HTMLElement, word: string) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.textContent === word) {
      const a = document.createElement("a");
      n.parentNode!.insertBefore(a, n);
      a.appendChild(n);
      return;
    }
  }
  throw new Error("text not found");
}

function Ticker({ show }: { show: boolean }) {
  return <p>{show ? "KAYNES" : null}{show ? null : "none"}</p>;
}

function renderAndRewrite() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<Ticker show />));
  wrapTickerLikeAnExtension(container, "KAYNES");
  // React now removes the "KAYNES" text node from the <p> it put it in.
  act(() => root.render(<Ticker show={false} />));
  return { container, root };
}

describe("domGuard", () => {
  it("without the guard, React crashes when an extension moved its node (the reported error)", () => {
    expect(renderAndRewrite).toThrow(/not a child of this node/);
  });

  it("with the guard, React finishes the update", () => {
    resetDomGuardForTests();
    installDomGuard();
    const { container, root } = renderAndRewrite();
    expect(container.textContent).toBe("none");
    act(() => root.unmount());
  });

  it("insertBefore with a moved reference node appends instead of throwing", () => {
    resetDomGuardForTests();
    installDomGuard();
    const parent = document.createElement("div");
    const ref = document.createElement("span");
    parent.appendChild(ref);
    document.createElement("a").appendChild(ref); // moved elsewhere
    const node = document.createElement("b");
    expect(() => parent.insertBefore(node, ref)).not.toThrow();
    expect(parent.lastChild).toBe(node);
  });
});
