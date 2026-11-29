import { createElement } from "../../apps/web/node_modules/react";
import { renderToStaticMarkup } from "../../apps/web/node_modules/react-dom/server";
import { describe, expect, test } from "bun:test";
import { OnDemandPanel, toError } from "../../apps/web/src/components/OnDemandPanel";
import { OnDemandHttpError } from "../../apps/web/src/lib/on-demand";

describe("OnDemandPanel", () => {
  test("renders honest provider-rest provenance and locked-boundary copy", () => {
    const html = renderToStaticMarkup(createElement(OnDemandPanel) as never);
    expect(html).toContain("provider-rest");
    expect(html).toContain("not live ticks");
    expect(html).toContain("No live selection, SSE event, or persistent tick storage is created.");
    expect(html).toContain("no fallback and no Automatic option");
    expect(html).toContain("locked production composition this read reports unavailable honestly");
    expect(html).toContain("Choose provider");
    expect(html).not.toContain('value="Automatic"');
  });

  test("maps unavailable/locked errors honestly", () => {
    expect(toError(new OnDemandHttpError("unavailable", "On-demand provider reads are locked in this composition")))
      .toBe("Unavailable (locked or no provider wired): On-demand provider reads are locked in this composition");
    expect(toError(new OnDemandHttpError("provider", "Provider read failed")))
      .toBe("Provider error: Provider read failed");
  });
});
