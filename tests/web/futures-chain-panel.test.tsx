import { createElement } from "../../apps/web/node_modules/react";
import { renderToStaticMarkup } from "../../apps/web/node_modules/react-dom/server";
import { describe, expect, test } from "bun:test";
import { FuturesChainPanel, toError } from "../../apps/web/src/components/FuturesChainPanel";
import { FuturesChainHttpError } from "../../apps/web/src/lib/futures-chain";

describe("FuturesChainPanel", () => {
  test("renders honest derivation attribution and locked-boundary copy", () => {
    const html = renderToStaticMarkup(createElement(FuturesChainPanel) as never);
    expect(html).toContain("Derivation is attributed honestly");
    expect(html).toContain("FYERS uses a native endpoint");
    expect(html).toContain("Upstox is derived from catalogue rows plus quotes");
    expect(html).toContain("No OI, Greeks, or IV are fabricated");
    expect(html).toContain("no fallback and no Automatic option");
    expect(html).toContain("locked production composition this read reports unavailable honestly");
    expect(html).toContain("Choose provider");
    expect(html).not.toContain('value="Automatic"');
  });

  test("maps unavailable/locked errors honestly", () => {
    expect(toError(new FuturesChainHttpError("unavailable", "Futures-chain provider reads are locked in this composition")))
      .toBe("Unavailable (locked or no provider wired): Futures-chain provider reads are locked in this composition");
    expect(toError(new FuturesChainHttpError("validation", "provider (UPSTOX|FYERS) and underlying are required")))
      .toBe("Validation error: provider (UPSTOX|FYERS) and underlying are required");
  });
});
