import { describe, expect, it } from "vitest";
import { stripBookingModules, visibleText } from "./lib/html-extract.mjs";

describe("stripBookingModules", () => {
  it("removes marked elements with nested children and leaves the rest byte-identical", () => {
    const before = '<div class="a"><p>Tips</p></div><div class="mt-10 flex"><a href="/x">Enquire</a></div>';
    const withModule =
      '<div class="a"><p>Tips</p></div><div data-booking-module="panel" class="card"><div><h2>Book</h2><div>Inner</div></div></div><div class="mt-10 flex"><a href="/x">Enquire</a><span data-booking-module="cta"><a href="/book/">Book now</a></span></div>';
    const { html, count } = stripBookingModules(withModule);
    expect(count).toBe(2);
    expect(html).toBe(before);
    expect(visibleText(html)).toBe(visibleText(before));
  });

  it("is a no-op without modules", () => {
    expect(stripBookingModules("<p>x</p>")).toEqual({ html: "<p>x</p>", count: 0 });
  });

  it("refuses unbalanced markup", () => {
    expect(() => stripBookingModules('<div data-booking-module="x"><div></div>')).toThrow(/Unbalanced/);
  });
});
